import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { parse as parseYaml } from "yaml";

export const STATE_PATH = ".github/template-sync-state.json";
export const CONFIG_PATH = ".github/template-sync.yml";

const TOKEN_NAMES = [
  "owner",
  "owner_lower",
  "owner_slug",
  "kebab",
  "pascal",
  "camel",
  "display",
  "slug",
  "slug_no_prefix",
];
const TOKEN_RE = /\{(owner|owner_lower|owner_slug|kebab|pascal|camel|display|slug|slug_no_prefix)\}/g;
const TOML_TABLE_RE = /^\[([^\]]+)]\s*$/gm;
const TOML_KEY_RE = /^([A-Za-z0-9_-]+)\s*=/;

/** Shared GitHub/org files. Stack-specific paths belong in each template's config. */
export const DEFAULT_OVERWRITE = [
  ".editorconfig",
  ".github/renovate.json5",
  ".github/ISSUE_TEMPLATE/**",
  ".github/PULL_REQUEST_TEMPLATE.md",
  "CODE_OF_CONDUCT.md",
  "CONTRIBUTING.md",
];

export const DEFAULT_THREE_WAY = ["AGENTS.md"];

export const DEFAULT_EXCLUDE = [
  ".github/template-sync-state.json",
  ".github/template-sync.yml",
  "README.md",
];

export const DEFAULT_OWNER_FILES = ["README.md", "CONTRIBUTING.md"];

export function defaultConfig() {
  return {
    source: "",
    source_ref: "",
    source_sha: "",
    prefer_branch: "main",
    overwrite: [...DEFAULT_OVERWRITE],
    merge_toml: [],
    merge_json: [],
    three_way: [...DEFAULT_THREE_WAY],
    exclude: [...DEFAULT_EXCLUDE],
    // Destination-side opt-out. `local_exclude_parent` names the only parent these
    // patterns apply to, because GitHub copies this file into every generated repo.
    local_exclude: [],
    local_exclude_parent: "",
    identity: {
      prefix: "",
      extra: {},
      owner_files: [...DEFAULT_OWNER_FILES],
    },
  };
}

export function isBinary(data) {
  return Buffer.isBuffer(data) && data.includes(0);
}

export function pathMatches(path, pattern) {
  const normalized = path.replaceAll("\\", "/").replace(/^\.\//, "");
  const glob = pattern.replaceAll("\\", "/");
  if (glob.endsWith("/**")) {
    const prefix = glob.slice(0, -3).replace(/\/$/, "");
    return normalized === prefix || normalized.startsWith(`${prefix}/`);
  }
  return globMatch(normalized, glob) || globMatch(basename(normalized), glob);
}

function globMatch(value, pattern) {
  let regex = "^";
  for (const char of pattern) {
    if (char === "*") regex += ".*";
    else if (char === "?") regex += ".";
    else regex += char.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  regex += "$";
  return new RegExp(regex).test(value);
}

/** Settings the engine understands; anything else is a typo the sync must not ignore. */
export const CONFIG_KEYS = [
  "source",
  "source_ref",
  "source_sha",
  "prefer_branch",
  "overwrite",
  "merge_toml",
  "merge_json",
  "three_way",
  "exclude",
  "local_exclude",
  "local_exclude_parent",
  "identity",
];

const STRING_KEYS = ["source", "source_ref", "source_sha", "prefer_branch"];
const LIST_KEYS = ["overwrite", "merge_toml", "merge_json", "three_way", "exclude"];
const IDENTITY_KEYS = ["prefix", "extra", "owner_files"];

/** A single setting that must read as text; yaml may hand back a number or a bool. */
function configString(field, value) {
  if (value === null || value === undefined) return "";
  if (Array.isArray(value) && value.length === 0) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  throw new Error(`${field}: expected a single value, got ${JSON.stringify(value)}`);
}

/** A glob list: a block list, a flow sequence, a single pattern, or nothing. Anything else is a config error. */
function globList(field, value) {
  if (value === null || value === undefined) return [];
  if (Array.isArray(value)) {
    return value.map((item) => {
      if (item !== null && typeof item === "object") {
        throw new Error(`${field}: expected a list of glob patterns, got ${JSON.stringify(value)}`);
      }
      return String(item);
    });
  }
  if (typeof value === "string") return value === "" ? [] : [value];
  if (typeof value === "number" || typeof value === "boolean") return [String(value)];
  throw new Error(`${field}: expected a list of glob patterns, got ${JSON.stringify(value)}`);
}

/** A single `owner/repo`. */
function repoName(field, value) {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  throw new Error(`${field}: expected a single "owner/repo", got ${JSON.stringify(value)}`);
}

/** Point at the yaml line the parser refused; its own message names the problem, not the key. */
function offendingLine(text, error) {
  const offset = error.pos?.[0];
  if (typeof offset !== "number") return "";
  const lines = text.split(/\r?\n/);
  const index = text.slice(0, offset).split(/\r?\n/).length - 1;
  const source = lines[index]?.trim();
  return source ? ` (line ${index + 1}: ${source})` : ` (line ${index + 1})`;
}

/**
 * Parse the destination config with a real YAML parser, so indentation, quoting,
 * comments and block/flow lists behave like yaml instead of like a line scanner.
 * Unknown keys are refused: a silently ignored key is a sync that silently does
 * the wrong thing.
 */
export function parseConfigText(text, file = CONFIG_PATH) {
  let parsed;
  try {
    // `failsafe` keeps every scalar as written: `source_sha: 1234567e10` must not lose
    // precision to a float. `uniqueKeys` (the default) turns a duplicated key into an error.
    parsed = parseYaml(text, { schema: "failsafe", uniqueKeys: true, prettyErrors: false });
  } catch (error) {
    throw new Error(`${file}: ${error.message}${offendingLine(text, error)}`);
  }
  if (parsed === null || parsed === undefined) return {};
  if (typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${file}: expected a mapping of settings, got ${JSON.stringify(parsed)}`);
  }
  for (const key of Object.keys(parsed)) {
    if (!CONFIG_KEYS.includes(key)) {
      throw new Error(`${file}: unknown key "${key}"; valid keys are ${CONFIG_KEYS.join(", ")}`);
    }
  }
  return parsed;
}

export function loadConfig(root, { readFile = readFileSync } = {}) {
  const config = defaultConfig();
  let text;
  try {
    text = readFile(join(root, CONFIG_PATH), "utf8");
  } catch {
    return config;
  }

  const parsed = parseConfigText(text);
  for (const field of STRING_KEYS) {
    if (field in parsed) config[field] = configString(field, parsed[field]);
  }
  for (const field of LIST_KEYS) {
    if (field in parsed) config[field] = globList(field, parsed[field]);
  }
  if ("local_exclude" in parsed) config.local_exclude = globList("local_exclude", parsed.local_exclude);
  if ("local_exclude_parent" in parsed) {
    config.local_exclude_parent = repoName("local_exclude_parent", parsed.local_exclude_parent);
  }
  const identity = parsed.identity;
  if (identity !== null && identity !== undefined) {
    if (typeof identity !== "object" || Array.isArray(identity)) {
      throw new Error(`identity: expected a mapping, got ${JSON.stringify(identity)}`);
    }
    for (const key of Object.keys(identity)) {
      if (!IDENTITY_KEYS.includes(key)) {
        throw new Error(`identity: unknown key "${key}"; valid keys are ${IDENTITY_KEYS.join(", ")}`);
      }
    }
    if ("prefix" in identity) config.identity.prefix = configString("identity.prefix", identity.prefix);
    if ("extra" in identity) {
      const extra = identity.extra;
      if (extra === null || extra === undefined) config.identity.extra = {};
      else if (typeof extra !== "object" || Array.isArray(extra)) {
        throw new Error(`identity.extra: expected a mapping of literal to replacement, got ${JSON.stringify(extra)}`);
      } else {
        config.identity.extra = Object.fromEntries(
          Object.entries(extra).map(([literal, replacement]) => [literal, configString(`identity.extra.${literal}`, replacement)]),
        );
      }
    }
    if ("owner_files" in identity) {
      config.identity.owner_files = globList("identity.owner_files", identity.owner_files);
    }
  }
  return config;
}

export function pascalToCamel(value) {
  return value ? value[0].toLowerCase() + value.slice(1) : value;
}

export function pascalToDisplay(value) {
  return value.replace(/([a-z0-9])([A-Z])/g, "$1 $2");
}

export function kebabToPascal(value) {
  return value
    .replace(/(^|[-_])([A-Za-z0-9])/g, (_all, _sep, char) => char.toUpperCase())
    .replaceAll(/[-_]/g, "");
}

/**
 * Strip an organization prefix from a repository name, case-insensitively.
 * Only strips when the prefix is followed by an uppercase letter or a separator,
 * so unrelated names sharing the prefix (e.g. `NTools`) are left untouched.
 * This mirrors the shell logic used by generated projects' setup workflow.
 */
export function stripRepoPrefix(repoName, prefix) {
  if (!prefix || !repoName.toLowerCase().startsWith(prefix.toLowerCase())) return repoName;
  const rest = repoName.slice(prefix.length);
  if (/^[A-Z]/.test(rest)) return rest;
  if (/^[-_]/.test(rest)) return rest.slice(1);
  return repoName;
}

export function identityFromRepo(owner, repoName, prefix = "") {
  const pascal = kebabToPascal(repoName);
  const short = stripRepoPrefix(repoName, prefix);
  return {
    owner,
    owner_lower: owner.toLowerCase(),
    owner_slug: owner.toLowerCase().replaceAll(/[^a-z0-9]/g, ""),
    kebab: repoName,
    pascal,
    camel: pascalToCamel(pascal),
    display: pascalToDisplay(pascal),
    slug: repoName.toLowerCase().replaceAll(/[^a-z0-9]/g, ""),
    slug_no_prefix: short.toLowerCase().replaceAll(/[^a-z0-9]/g, ""),
  };
}

export function interpolate(template, identity) {
  return template.replace(TOKEN_RE, (_all, name) => identity[name] ?? "");
}

export function replacementPairs(source, dest, extra = {}) {
  const pairs = [];
  for (const [find, replace] of Object.entries(extra)) {
    pairs.push([String(find), interpolate(String(replace), dest)]);
  }
  pairs.push(
    [source.kebab, dest.kebab],
    [source.display, dest.kebab],
    [source.pascal, dest.pascal],
    [source.camel, dest.camel],
    [source.slug, dest.slug],
  );
  pairs.sort((left, right) => right[0].length - left[0].length || left[0].localeCompare(right[0]));
  return pairs.filter(([oldValue, newValue]) => oldValue && oldValue !== newValue);
}

function shouldReplaceOwner(relPath, config) {
  return (config.identity?.owner_files ?? DEFAULT_OWNER_FILES).some((pattern) => pathMatches(relPath, pattern));
}

export function substitute(text, source, dest, relPath, config = defaultConfig()) {
  let pairs = replacementPairs(source, dest, config.identity?.extra);
  if (shouldReplaceOwner(relPath, config) && source.owner !== dest.owner) {
    pairs = [...pairs, [source.owner, dest.owner]];
    pairs.sort((left, right) => right[0].length - left[0].length || left[0].localeCompare(right[0]));
  }
  for (const [oldValue, newValue] of pairs) {
    text = text.split(oldValue).join(newValue);
  }
  return text;
}

export function mapPath(relPath, source, dest, config = defaultConfig()) {
  return substitute(relPath, source, dest, relPath, config);
}

export function classifyFile(relPath, config) {
  // GITHUB_TOKEN cannot create or update files under .github/workflows/.
  if (pathMatches(relPath, ".github/workflows/**")) return null;
  // Dest config (source pointer / nested extras) is not the parent strategy file.
  if (pathMatches(relPath, CONFIG_PATH)) return null;
  // The parent's own baseline says nothing about this repository.
  if (pathMatches(relPath, STATE_PATH)) return null;
  if (config.exclude.some((pattern) => pathMatches(relPath, pattern))) return null;
  if ((config.merge_toml ?? []).some((pattern) => pathMatches(relPath, pattern))) return "merge_toml";
  if ((config.merge_json ?? []).some((pattern) => pathMatches(relPath, pattern))) return "merge_json";
  if (config.three_way.some((pattern) => pathMatches(relPath, pattern))) return "three_way";
  if (config.overwrite.some((pattern) => pathMatches(relPath, pattern))) return "overwrite";
  return null;
}

/**
 * Patterns the destination refuses from this parent, empty unless `local_exclude_parent`
 * names it. GitHub copies `.github/template-sync.yml` into every repo generated from this
 * one, so an unscoped list would block the same paths in the child's own sync, whose
 * parent is different.
 */
export function localExcludePatterns(config, parentRepo) {
  const patterns = config.local_exclude ?? [];
  const scope = config.local_exclude_parent ?? "";
  if (!scope || patterns.length === 0) return [];
  return scope.toLowerCase() === String(parentRepo ?? "").toLowerCase() ? patterns : [];
}

/**
 * A destination path matching `local_exclude` is never taken from the parent, whatever
 * the parent strategy says: no addition, no update, no deletion, no merge. Patterns are
 * matched on the destination path only, that is after `mapPath`, because that is the path
 * the child repo author sees. A pattern without a folder matches the file name anywhere.
 */
export function isLocallyExcluded(destRelPath, patterns) {
  return patterns.some((pattern) => pathMatches(destRelPath, pattern));
}

function splitTomlSections(text) {
  const matches = [...text.matchAll(TOML_TABLE_RE)];
  if (matches.length === 0) return { preamble: text, sections: [] };
  const preamble = text.slice(0, matches[0].index);
  const sections = matches.map((match, index) => {
    const end = index + 1 < matches.length ? matches[index + 1].index : text.length;
    return { name: match[1], body: text.slice(match.index, end) };
  });
  return { preamble, sections };
}

function tomlKeyLines(sectionBody) {
  const keys = {};
  for (const line of sectionBody.split(/\r?\n/).slice(1)) {
    const stripped = line.trim();
    if (!stripped || stripped.startsWith("#")) continue;
    const match = TOML_KEY_RE.exec(stripped);
    if (match) keys[match[1]] = line;
  }
  return keys;
}

export function mergeToml(templateText, destText) {
  if (!destText.trim()) return templateText.endsWith("\n") ? templateText : `${templateText}\n`;

  const template = splitTomlSections(templateText);
  const dest = splitTomlSections(destText);
  const destMap = Object.fromEntries(dest.sections.map((section) => [section.name, section.body]));
  const templateMap = Object.fromEntries(template.sections.map((section) => [section.name, section.body]));

  const orderedNames = [];
  for (const section of dest.sections) {
    if (!orderedNames.includes(section.name)) orderedNames.push(section.name);
  }
  for (const section of template.sections) {
    if (!orderedNames.includes(section.name)) orderedNames.push(section.name);
  }

  const output = dest.preamble ? [dest.preamble] : [];
  for (const name of orderedNames) {
    const destBody = destMap[name];
    const templateBody = templateMap[name];
    if (destBody == null && templateBody != null) {
      output.push(templateBody.endsWith("\n") ? templateBody : `${templateBody}\n`);
      continue;
    }
    if (templateBody == null) {
      output.push(destBody.endsWith("\n") ? destBody : `${destBody}\n`);
      continue;
    }

    const templateKeys = tomlKeyLines(templateBody);
    const newLines = [];
    const replaced = new Set();
    for (const line of destBody.split(/\r?\n/)) {
      const stripped = line.trim();
      const match = stripped && !stripped.startsWith("#") ? TOML_KEY_RE.exec(stripped) : null;
      const key = match?.[1];
      if (key && key in templateKeys) {
        newLines.push(templateKeys[key]);
        replaced.add(key);
      } else {
        newLines.push(line);
      }
    }

    const missing = Object.keys(templateKeys).filter((key) => !replaced.has(key));
    if (missing.length > 0) {
      let insertAt = newLines.length;
      while (insertAt > 0 && !newLines[insertAt - 1].trim()) insertAt -= 1;
      for (const key of missing) {
        newLines.splice(insertAt, 0, templateKeys[key]);
        insertAt += 1;
      }
    }

    const body = newLines.join("\n");
    output.push(body.endsWith("\n") ? body : `${body}\n`);
  }

  let merged = output.join("");
  if (!merged.endsWith("\n")) merged += "\n";
  return merged;
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function deepMergeJson(dest, template) {
  if (isPlainObject(dest) && isPlainObject(template)) {
    const output = { ...dest };
    for (const key of Object.keys(template)) {
      output[key] = key in dest ? deepMergeJson(dest[key], template[key]) : template[key];
    }
    return output;
  }
  return template;
}

function detectJsonIndent(text) {
  const match = text.match(/\n( +)"/);
  return match ? match[1].length : 2;
}

export function mergeJson(templateText, destText) {
  const incoming = JSON.parse(templateText);
  if (!destText.trim()) {
    return `${JSON.stringify(incoming, null, 2)}\n`;
  }
  const dest = JSON.parse(destText);
  const merged = deepMergeJson(dest, incoming);
  return `${JSON.stringify(merged, null, detectJsonIndent(destText))}\n`;
}

export function threeWayMerge(ancestor, dest, incoming) {
  const dir = mkdtempSync(join(tmpdir(), "template-sync-"));
  try {
    const destFile = join(dir, "dest");
    const ancestorFile = join(dir, "ancestor");
    const incomingFile = join(dir, "incoming");
    writeFileSync(destFile, dest);
    writeFileSync(ancestorFile, ancestor);
    writeFileSync(incomingFile, incoming);
    try {
      const stdout = execFileSync(
        "git",
        ["merge-file", "-p", "-L", "dest", "-L", "ancestor", "-L", "template", destFile, ancestorFile, incomingFile],
        { encoding: "utf8" },
      );
      return { text: stdout, conflict: false };
    } catch (error) {
      if (error.status > 0 && error.status < 128 && typeof error.stdout === "string") {
        return { text: error.stdout, conflict: true };
      }
      throw error;
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export { TOKEN_NAMES };
