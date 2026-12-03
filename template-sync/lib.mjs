import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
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

/**
 * Shared GitHub/org files. Stack-specific paths belong in each template's config.
 * They are merged, not overwritten: `overwrite` really hands the parent's file over,
 * and a repo that edited its CONTRIBUTING or its issue templates must keep that.
 */
export const DEFAULT_THREE_WAY = [
  ".editorconfig",
  ".github/renovate.json5",
  ".github/ISSUE_TEMPLATE/**",
  ".github/PULL_REQUEST_TEMPLATE.md",
  "CODE_OF_CONDUCT.md",
  "CONTRIBUTING.md",
  "AGENTS.md",
];

/** Nothing is overwritten unless the template says so. */
export const DEFAULT_OVERWRITE = [];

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

/** A `[table]` or `[[array of tables]]` header line, matched by its normalized name. */
function parseTomlHeader(line) {
  const match = /^\s*(\[\[?)(.+?)(\]\]?)\s*(?:#.*)?$/.exec(line);
  if (!match) return null;
  const isArray = match[1] === "[[";
  if (isArray !== (match[3] === "]]")) return null;
  return { isArray, name: normalizeTomlKeyPath(match[2]) };
}
/** A `key = value` line, including dotted and quoted keys. */
const TOML_KEY_RE = /^\s*((?:[A-Za-z0-9_-]+|"[^"]*"|'[^']*')(?:\s*\.\s*(?:[A-Za-z0-9_-]+|"[^"]*"|'[^']*'))*)\s*=/;
const MULTILINE_STRING_RE = /"""|'''/;

/** `"kotlin"` and `kotlin`, or `a . b` and `a.b`, name the same key. */
function normalizeTomlKeyPath(raw) {
  const parts = [];
  let current = "";
  let quote = null;
  for (let index = 0; index < raw.length; index += 1) {
    const char = raw[index];
    if (quote) {
      if (char === "\\" && quote === '"') {
        current += raw[index + 1] ?? "";
        index += 1;
      } else if (char === quote) quote = null;
      else current += char;
      continue;
    }
    if (char === '"' || char === "'") quote = char;
    else if (char === ".") {
      parts.push(current.trim());
      current = "";
    } else current += char;
  }
  parts.push(current.trim());
  // Joined with a character no key holds, so `"a.b"` (one key) stays apart from `a.b` (two).
  return parts.join("\u0000");
}

/** Net `[`/`{` openings of one line, ignoring quoted text and comments. */
function bracketDelta(text) {
  let depth = 0;
  let quote = null;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (quote) {
      if (char === "\\" && quote === '"') index += 1;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === "#") break;
    if (char === "[" || char === "{") depth += 1;
    else if (char === "]" || char === "}") depth -= 1;
  }
  return depth;
}

/**
 * Split a TOML document into raw lines and key entries per table, keeping the order
 * and the comments the destination wrote. A key whose value spans lines (arrays,
 * inline tables) is kept as one entry; a multi-line string literal is refused, the
 * whole file then falls back to the line merge.
 */
function parseTomlDocument(text) {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  const trailing = lines.length > 1 && lines[lines.length - 1] === "";
  if (trailing) lines.pop();
  const root = { id: "", header: null, entries: [] };
  const sections = [root];
  const seen = new Map();
  let current = root;
  let fallback = false;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const header = parseTomlHeader(line);
    if (header) {
      const id = `${header.isArray ? "[[" : "["}${header.name}${header.isArray ? "]]" : "]"}`;
      const count = seen.get(id) ?? 0;
      seen.set(id, count + 1);
      current = { id: `${id}#${count}`, header: line, entries: [], blankBefore: index > 0 && lines[index - 1].trim() === "" };
      sections.push(current);
      continue;
    }
    const key = TOML_KEY_RE.exec(line);
    if (!key) {
      current.entries.push({ kind: "raw", text: line });
      continue;
    }
    const value = [line];
    if (MULTILINE_STRING_RE.test(line)) fallback = true;
    let depth = bracketDelta(line.slice(key[0].length));
    while (depth > 0 && index + 1 < lines.length) {
      index += 1;
      value.push(lines[index]);
      if (MULTILINE_STRING_RE.test(lines[index])) fallback = true;
      depth += bracketDelta(lines[index]);
    }
    current.entries.push({ kind: "key", key: normalizeTomlKeyPath(key[1]), lines: value });
  }
  return { eol, trailing, sections, fallback };
}

/** What a table holds, to tell an unchanged table from one the parent edited. */
function tomlSectionValues(section) {
  return JSON.stringify(section.entries
    .filter((entry) => entry.kind === "key")
    .map((entry) => [entry.key, entry.lines.join("\n").trim()]));
}

function tomlKeyMap(document) {
  const map = new Map();
  for (const section of document.sections) {
    const keys = new Map();
    for (const entry of section.entries) {
      if (entry.kind === "key" && !keys.has(entry.key)) keys.set(entry.key, entry.lines.join("\n"));
    }
    map.set(section.id, keys);
  }
  return map;
}

/** What one key becomes: keep the destination text, take the parent text, or conflict. */
function mergeTomlKey(ancestorValue, destValue, incomingValue) {
  if (destValue === incomingValue) return { kind: "keep" };
  if (destValue === ancestorValue) return incomingValue === undefined ? { kind: "drop" } : { kind: "take", value: incomingValue };
  if (incomingValue === ancestorValue) return { kind: "keep" };
  return { kind: "conflict", incoming: incomingValue };
}

/**
 * Merge a TOML file key by key inside each table. The destination keeps its order,
 * comments and formatting; only the keys the parent changed move, and a key changed
 * differently on both sides gets conflict markers around that line alone. Returns
 * `null` when the file must fall back to the line merge.
 */
export function mergeToml(ancestorText, destText, incomingText) {
  if (!destText.trim()) {
    const text = incomingText.endsWith("\n") ? incomingText : `${incomingText}\n`;
    return { text, conflict: false };
  }
  const ancestor = parseTomlDocument(ancestorText);
  const dest = parseTomlDocument(destText);
  const incoming = parseTomlDocument(incomingText);
  if (ancestor.fallback || dest.fallback || incoming.fallback) return null;
  // Array-of-tables elements are matched by position. Once either side adds, removes or
  // moves a table, a position can name another element, so leave the file to the line merge.
  const layout = (document) => document.sections.map((section) => section.id).join("\n");
  const hasArrayTables = [ancestor, dest, incoming].some((document) =>
    document.sections.some((section) => section.id.startsWith("[[")));
  if (hasArrayTables && (layout(dest) !== layout(ancestor) || layout(incoming) !== layout(ancestor))) return null;

  const ancestorKeys = tomlKeyMap(ancestor);
  const destKeys = tomlKeyMap(dest);
  const incomingKeys = tomlKeyMap(incoming);
  const sectionsById = (document) => new Map(document.sections.map((section) => [section.id, section]));
  const destSections = sectionsById(dest);
  const ancestorSections = sectionsById(ancestor);
  const incomingSections = sectionsById(incoming);

  const order = [...new Set(
    [...dest.sections, ...incoming.sections, ...ancestor.sections].map((section) => section.id),
  )];
  const out = [];
  let conflict = false;
  for (const id of order) {
    const destSection = destSections.get(id);
    if (!destSection) {
      const incomingSection = incomingSections.get(id);
      if (!incomingSection) continue;
      const ancestorSection = ancestorSections.get(id);
      if (!ancestorSection) {
        // The parent added this table.
        if (incomingSection.blankBefore && out.length > 0 && out[out.length - 1].trim() !== "") out.push("");
        out.push(incomingSection.header);
        for (const entry of incomingSection.entries) out.push(entry.kind === "key" ? entry.lines.join("\n") : entry.text);
        continue;
      }
      // The destination deleted the table: it stays deleted unless the parent changed it,
      // in which case a human has to choose.
      if (tomlSectionValues(ancestorSection) === tomlSectionValues(incomingSection)) continue;
      out.push("<<<<<<< dest", "=======");
      out.push(incomingSection.header);
      for (const entry of incomingSection.entries) out.push(entry.kind === "key" ? entry.lines.join("\n") : entry.text);
      out.push(">>>>>>> template");
      conflict = true;
      continue;
    }
    const ancestorSection = ancestorSections.get(id);
    if (destSection.header && ancestorSection && !incomingSections.has(id)
      && tomlSectionValues(destSection) === tomlSectionValues(ancestorSection)) {
      // The parent deleted a table this repository left as it was. An empty header
      // would still declare it, and add an element to an array of tables.
      while (out.length > 0 && out[out.length - 1].trim() === "") out.pop();
      continue;
    }
    if (destSection.header) {
      if (destSection.blankBefore && out.length > 0 && out[out.length - 1].trim() !== "") out.push("");
      out.push(destSection.header);
    }
    const sectionStart = out.length;
    const ancestorValues = ancestorKeys.get(id) ?? new Map();
    const destValues = destKeys.get(id) ?? new Map();
    const incomingValues = incomingKeys.get(id) ?? new Map();
    const emitted = new Set();
    for (const entry of destSection.entries) {
      if (entry.kind === "raw") {
        out.push(entry.text);
        continue;
      }
      const destValue = entry.lines.join("\n");
      emitted.add(entry.key);
      const decision = mergeTomlKey(ancestorValues.get(entry.key), destValue, incomingValues.get(entry.key));
      if (decision.kind === "keep") out.push(destValue);
      else if (decision.kind === "take") out.push(decision.value);
      else if (decision.kind === "drop") continue;
      else {
        out.push("<<<<<<< dest", destValue, "=======", decision.incoming ?? "", ">>>>>>> template");
        conflict = true;
      }
    }
    // Keys this table does not show: added by the parent, or deleted down here.
    const appended = [];
    const removed = [];
    for (const [key, incomingValue] of incomingValues) {
      if (emitted.has(key) || destValues.has(key)) continue;
      if (incomingValue === ancestorValues.get(key)) continue;
      if (ancestorValues.has(key)) removed.push(incomingValue);
      else appended.push(incomingValue);
    }
    if (appended.length > 0 || removed.length > 0) {
      let at = out.length;
      while (at > sectionStart && out[at - 1].trim() === "") at -= 1;
      const blocks = [...appended];
      for (const value of removed) blocks.push("<<<<<<< dest", "=======", value, ">>>>>>> template");
      if (removed.length > 0) conflict = true;
      out.splice(at, 0, ...blocks);
    }
  }

  let text = out.join("\n");
  if (dest.eol !== "\n") text = text.replaceAll("\n", dest.eol);
  if (dest.trailing) text += dest.eol;
  return { text, conflict };
}

const JSON_CONFLICT = Symbol("json-conflict");

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function detectJsonIndent(text) {
  const match = text.match(/\n( +)"/);
  return match ? match[1].length : 2;
}

/**
 * Three-way merge over JSON values: objects merge by key, arrays and scalars are
 * atomic. A key changed differently on both sides cannot be expressed without
 * breaking the file, so the caller falls back to the line merge and reports it.
 */
function mergeJsonValue(ancestor, dest, incoming) {
  if (isDeepStrictEqual(dest, incoming)) return dest;
  if (isDeepStrictEqual(dest, ancestor)) return incoming;
  if (isDeepStrictEqual(incoming, ancestor)) return dest;
  if (isPlainObject(ancestor) && isPlainObject(dest) && isPlainObject(incoming)) {
    // A null prototype keeps a "__proto__" key as data instead of setting the prototype.
    const merged = Object.create(null);
    for (const key of new Set([...Object.keys(dest), ...Object.keys(incoming)])) {
      const value = mergeJsonValue(ancestor[key], dest[key], incoming[key]);
      if (value === JSON_CONFLICT) return JSON_CONFLICT;
      if (value !== undefined) merged[key] = value;
    }
    return merged;
  }
  return JSON_CONFLICT;
}

/** Returns `null` when the file must fall back to the line merge. */
export function mergeJson(ancestorText, destText, incomingText) {
  let incoming;
  let dest;
  try {
    incoming = JSON.parse(incomingText);
  } catch {
    return null;
  }
  if (!destText.trim()) return { text: `${JSON.stringify(incoming, null, 2)}\n`, conflict: false };
  try {
    dest = JSON.parse(destText);
  } catch {
    return null;
  }
  let ancestor;
  try {
    ancestor = JSON.parse(ancestorText);
  } catch {
    ancestor = undefined;
  }
  const merged = mergeJsonValue(ancestor, dest, incoming);
  if (merged === JSON_CONFLICT) return null;
  return { text: `${JSON.stringify(merged, null, detectJsonIndent(destText))}\n`, conflict: false };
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
