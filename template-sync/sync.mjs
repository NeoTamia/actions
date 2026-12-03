#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  STATE_PATH,
  classifyFile,
  identityFromRepo,
  isBinary,
  isLocallyExcluded,
  loadConfig,
  localExcludePatterns,
  mapPath,
  mergeJson,
  mergeToml,
  substitute,
  threeWayMerge,
} from "./lib.mjs";

function run(args, { cwd, env, check = true, encoding = "utf8" } = {}) {
  try {
    const stdout = execFileSync(args[0], args.slice(1), {
      cwd,
      env: { ...process.env, ...env },
      encoding,
      stdio: ["pipe", "pipe", "pipe"],
    });
    return { status: 0, stdout, stderr: "" };
  } catch (error) {
    const result = {
      status: error.status ?? 1,
      stdout: error.stdout ?? (encoding === "utf8" ? "" : Buffer.alloc(0)),
      stderr: error.stderr ?? "",
    };
    if (check) {
      const detail = typeof result.stderr === "string" ? result.stderr : "";
      const wrapped = new Error(`Command failed (${result.status}): ${args.join(" ")}\n${detail}`);
      wrapped.cause = error;
      throw wrapped;
    }
    return result;
  }
}

function gitShow(root, sha, relPath) {
  const result = run(["git", "show", `${sha}:${relPath}`], {
    cwd: root,
    check: false,
    encoding: "buffer",
  });
  if (result.status !== 0) return null;
  return result.stdout;
}

function gitRevParse(root, rev) {
  const result = run(["git", "rev-parse", rev], { cwd: root, check: false });
  return result.status === 0 ? result.stdout.trim() : null;
}

function selectedSourceFiles(root, config, ancestorSha) {
  const paths = run(["git", "diff", "--name-only", "--no-renames", "-z", ancestorSha, "HEAD"], { cwd: root });
  return paths.stdout.split("\0").filter(Boolean)
    .map((relPath) => ({ relPath, strategy: classifyFile(relPath, config) }))
    .filter(({ strategy }) => strategy);
}

export function resolveAncestor(sourceRoot, destRoot, templateRepo, explicitBase) {
  const state = loadState(destRoot);
  const savedTemplate = typeof state.template === "string" ? state.template : "";
  // GitHub copies the state file into every repository generated from a template, so a
  // generated repo starts with the state of its grandparent. Ignore it and fall back to
  // the tree match / source_sha detection instead of refusing to sync.
  const inherited = savedTemplate !== "" && savedTemplate.toLowerCase() !== String(templateRepo).toLowerCase();
  if (inherited) {
    console.log(`Ignoring sync state from ${savedTemplate}: this repository pulls ${templateRepo}, so that baseline is not ours`);
  }
  let sha = (inherited ? "" : state.sha) || explicitBase;
  if (!sha) {
    // GitHub generates a new root commit but preserves the template tree.
    const roots = run(["git", "rev-list", "--max-parents=0", "HEAD"], { cwd: destRoot }).stdout.trim().split("\n");
    const trees = new Set(roots.map((root) => gitRevParse(destRoot, `${root}^{tree}`)));
    const history = run(["git", "log", "--format=%H %T", "HEAD"], { cwd: sourceRoot }).stdout.trim().split("\n");
    sha = history.map((line) => line.split(" ")).find(([, tree]) => trees.has(tree))?.[0];
  }
  if (!sha || !/^[0-9a-f]{40}$/i.test(sha) || !gitRevParse(sourceRoot, `${sha}^{commit}`)) {
    if (!inherited && state.sha) {
      throw new Error(
        `Sync state ${STATE_PATH} does not name a commit of ${templateRepo} (${state.sha}). ` +
        "Fix or delete that file: source_sha is ignored while the state exists.",
      );
    }
    throw new Error("Cannot establish the template baseline. Check the saved sync state or set source_sha in the destination .github/template-sync.yml when no sync state exists.");
  }
  const isAncestor = (base, head) => run(["git", "merge-base", "--is-ancestor", base, head], {
    cwd: sourceRoot, check: false,
  }).status === 0;
  if (!isAncestor(sha, "HEAD") && !isAncestor("HEAD", sha)) {
    throw new Error(`Template history has diverged from baseline ${sha}. Merge the previously integrated template history into the selected source branch before syncing.`);
  }
  return sha;
}

function loadState(root) {
  const path = join(root, STATE_PATH);
  if (!existsSync(path)) return {};
  try {
    const data = JSON.parse(readFileSync(path, "utf8"));
    return data && typeof data === "object" ? data : {};
  } catch {
    return {};
  }
}

function writeState(root, templateRepo, sha) {
  const path = join(root, STATE_PATH);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify({ template: templateRepo, sha }, null, 2)}\n`);
}

function ghJson(args, token, { check = true } = {}) {
  const result = run(["gh", ...args], {
    env: { GH_TOKEN: token, GITHUB_TOKEN: token },
    check,
  });
  if (result.status !== 0) return null;
  const text = result.stdout.trim();
  return text ? JSON.parse(text) : null;
}

function appendOutput(name, value) {
  const file = process.env.GITHUB_OUTPUT;
  if (!file) return;
  if (String(value).includes("\n")) {
    appendFileSync(file, `${name}<<EOF\n${value}\nEOF\n`);
  } else {
    appendFileSync(file, `${name}=${value}\n`);
  }
}

/** A blocked sync must be visible in the run summary, not only in the log. */
function appendSummary(text) {
  const file = process.env.GITHUB_STEP_SUMMARY;
  if (!file) return;
  appendFileSync(file, `${text}\n`);
}

export const SYNC_BRANCH = "chore/template-sync";

/** The identity `create-pull-request` commits with, so its commits are recognisable. */
export const SYNC_BOT_AUTHOR = {
  name: "github-actions[bot]",
  email: "41898282+github-actions[bot]@users.noreply.github.com",
};

/**
 * A commit belongs to the sync through its author alone. A `Co-authored-by` trailer is
 * noise: a human resolving conflicts commits as themselves, whatever they credit.
 */
function isSyncCommit(commit) {
  const author = commit?.commit?.author ?? {};
  const email = String(author.email ?? "").toLowerCase();
  const name = String(author.name ?? "").toLowerCase();
  return email === SYNC_BOT_AUTHOR.email || name === SYNC_BOT_AUTHOR.name;
}

/**
 * Each run force-pushes `chore/template-sync`. A commit a human added there is a
 * conflict resolution, so an open sync pull request carrying one must stop the run
 * instead of being overwritten.
 */
export function syncPullRequestGuard({ destRepo, token, branch = SYNC_BRANCH, api = ghJson }) {
  const pullRequests = api(
    ["pr", "list", "--repo", destRepo, "--head", branch, "--state", "open", "--json", "number,url"],
    token,
    { check: false },
  );
  if (!Array.isArray(pullRequests)) {
    return {
      skip: true,
      reason: `Could not list the open pull requests of ${destRepo} on ${branch}. Check the token: this run could force-push over a resolved one.`,
    };
  }
  if (pullRequests.length === 0) return { skip: false };
  for (const pullRequest of pullRequests) {
    const url = pullRequest.url || `${destRepo} pull request #${pullRequest.number}`;
    const commits = api(["api", `repos/${destRepo}/pulls/${pullRequest.number}/commits?per_page=100`], token, { check: false });
    // One page holds 100 commits: a full page may hide a human commit on the next one.
    if (Array.isArray(commits) && commits.length >= 100) {
      return {
        skip: true,
        reason: `The open pull request ${url} has 100 commits or more, too many to check them all. Close it: this run would force-push over it.`,
      };
    }
    if (!Array.isArray(commits)) {
      return {
        skip: true,
        reason: `Could not read the commits of the open pull request ${url}. Close it or check the token: this run would force-push over it.`,
      };
    }
    const human = commits.find((commit) => !isSyncCommit(commit));
    if (human) {
      const author = human?.commit?.author?.name || "someone else";
      return {
        skip: true,
        reason: `The open pull request ${url} on ${branch} has a commit authored by ${author}, not by the sync. ` +
          "Review or close it first: this run would force-push over it.",
      };
    }
  }
  return { skip: false };
}

function gitMode(root, rev, relPath) {
  const result = run(["git", "ls-tree", rev, "--", relPath], { cwd: root, check: false });
  if (result.status !== 0) return null;
  return /^(\d{6}) (?:blob|commit) /m.exec(result.stdout)?.[1] ?? null;
}

export function applyFile({
  sourceRoot,
  destRoot,
  relPath,
  strategy,
  sourceId,
  destId,
  ancestorSha,
  config,
  log = console.log,
}) {
  const destRel = mapPath(relPath, sourceId, destId, config);
  const destFile = join(destRoot, destRel);
  const mode = gitMode(sourceRoot, "HEAD", relPath);
  const ancestorMode = gitMode(sourceRoot, ancestorSha, relPath);
  const raw = gitShow(sourceRoot, "HEAD", relPath);
  const baseRaw = gitShow(sourceRoot, ancestorSha, relPath);
  const before = existsSync(destFile) ? readFileSync(destFile) : null;
  const rewrite = (data) => data === null ? null : isBinary(data) ? data
    : Buffer.from(substitute(data.toString("utf8"), sourceId, destId, relPath, config));
  const incoming = rewrite(raw);
  const ancestor = rewrite(baseRaw);
  const equal = (a, b) => a === null || b === null ? a === b : a.equals(b);
  const executable = mode === "100755" ? true : mode === "100644" ? false : null;
  /**
   * Take the parent's executable bit, the only one Git tracks, when the parent changed
   * it or the file is new here: a bit this repository set on its own stays.
   */
  const applyMode = () => {
    if (executable === null || !existsSync(destFile)) return false;
    if (before !== null && mode === ancestorMode) return false;
    const current = statSync(destFile).mode & 0o7777;
    if (((current & 0o111) !== 0) === executable) return false;
    chmodSync(destFile, executable ? current | 0o111 : current & ~0o111);
    return true;
  };
  if (equal(ancestor, incoming)) {
    // Only the mode moved upstream, if anything: keep this repository's content.
    return { changed: applyMode(), conflict: false };
  }
  if (equal(before, incoming)) return { changed: applyMode(), conflict: false };

  // Writing a symlink as a regular file would replace the link with its target text.
  if (mode === "120000") {
    log(`::warning::Not syncing the symlink ${destRel}: the engine does not create symlinks`);
    return { changed: false, conflict: false, symlink: true };
  }

  const texts = {
    ancestor: ancestor?.toString("utf8") ?? "",
    dest: before?.toString("utf8") ?? "",
    incoming: incoming?.toString("utf8") ?? "",
  };
  const binary = [before, ancestor, incoming].some((data) => data && isBinary(data));
  const lineMerge = () => threeWayMerge(texts.ancestor, texts.dest, texts.incoming);

  let output;
  let conflict = false;
  if (strategy === "overwrite") {
    // The destination takes the parent's file as it is, divergences included.
    output = incoming;
  } else if (equal(before, ancestor)) {
    output = incoming;
  } else if (binary) {
    // Conflict markers cannot be written into a binary file: keep the destination copy
    // and report it, instead of stopping the whole sync.
    log(`::warning::Binary conflict in ${destRel}: kept this repository's version`);
    return { changed: applyMode(), conflict: "binary" };
  } else if ((strategy === "merge_toml" || strategy === "merge_json") && before !== null) {
    const merged = (strategy === "merge_toml" ? mergeToml : mergeJson)(texts.ancestor, texts.dest, texts.incoming);
    if (merged) {
      output = Buffer.from(merged.text);
      conflict = merged.conflict ? "markers" : false;
    } else {
      const fallback = lineMerge();
      output = Buffer.from(fallback.text);
      // No markers is not the same as nothing to review: the line merge decided.
      conflict = fallback.conflict ? "markers" : "line";
      log(`::notice::${strategy} could not merge ${destRel} by key; used the line merge`);
    }
  } else {
    const merged = lineMerge();
    output = Buffer.from(merged.text);
    conflict = merged.conflict ? "markers" : false;
    // Keep a local deletion when the merge produces no content.
    if (!conflict && before === null && output.length === 0) output = null;
  }

  if (equal(before, output)) {
    // Same content, different mode: a script the parent made executable still changes.
    return { changed: applyMode(), conflict };
  }
  if (output === null) rmSync(destFile, { force: true });
  else {
    mkdirSync(dirname(destFile), { recursive: true });
    writeFileSync(destFile, output);
    applyMode();
  }
  return { changed: true, conflict };
}

export function resolveParent(destRoot, destRepo, token, sourceRef = "", api = ghJson) {
  const destConfig = loadConfig(destRoot);
  let sourceRepo = destConfig.source || "";
  if (!sourceRepo) {
    const info = api(["api", `repos/${destRepo}`], token);
    sourceRepo = info?.template_repository?.full_name || "";
  }
  if (!sourceRepo) return null;

  let ref = sourceRef || destConfig.source_ref || "";
  if (!ref) {
    const prefer = destConfig.prefer_branch || "main";
    const branch = api(["api", `repos/${sourceRepo}/branches/${encodeURIComponent(prefer)}`], token, { check: false });
    if (branch) ref = prefer;
    else {
      const srcInfo = api(["api", `repos/${sourceRepo}`], token);
      ref = srcInfo?.default_branch || "main";
    }
  }
  return { repo: sourceRepo, ref };
}

function cloneSource(fullName, ref, dest, token) {
  run(
    ["gh", "repo", "clone", fullName, dest, "--", "--branch", ref],
    { env: { GH_TOKEN: token, GITHUB_TOKEN: token } },
  );
}

export function main(argv = process.argv.slice(2), { api = ghJson } = {}) {
  const { values } = parseArgs({
    args: argv,
    options: {
      dest: { type: "string", default: "." },
      "dest-repo": { type: "string" },
      source: { type: "string" },
      "source-ref": { type: "string" },
      "template-repo": { type: "string" },
      token: { type: "string" },
      "dry-run": { type: "boolean", default: false },
    },
    allowPositionals: false,
  });

  const destRoot = resolve(values.dest);
  const destRepo = values["dest-repo"] || process.env.GITHUB_REPOSITORY;
  if (!destRepo || !destRepo.includes("/")) {
    process.stderr.write("--dest-repo or GITHUB_REPOSITORY is required\n");
    return 1;
  }

  const token = values.token || process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
  const localSource = values.source ? resolve(values.source) : "";
  // A dry run never pushes, so it cannot wipe a human's commits on the sync branch.
  const apiReady = token ? api : null;
  if (apiReady && !values["dry-run"]) {
    const guard = syncPullRequestGuard({ destRepo, token, api: apiReady });
    if (guard.skip) {
      console.log(`::warning::${guard.reason}`);
      appendSummary(`### Template sync skipped\n\n${guard.reason}\n`);
      appendOutput("changed", "false");
      appendOutput("has_parent", "true");
      return 0;
    }
  }

  let parent;
  if (localSource) {
    parent = {
      repo: values["template-repo"] || loadConfig(destRoot).source || destRepo,
      ref: "HEAD",
    };
  } else {
    if (!token) {
      process.stderr.write("A GitHub token is required to read the parent template\n");
      return 1;
    }
    parent = resolveParent(destRoot, destRepo, token, values["source-ref"], api);
  }
  if (!parent) {
    console.log("No parent template (not generated from a GitHub template, no `source` in config). Skip.");
    appendOutput("changed", "false");
    appendOutput("has_parent", "false");
    return 0;
  }

  console.log(`Pulling ${parent.repo}@${parent.ref} into ${destRepo}`);
  appendOutput("has_parent", "true");
  appendOutput("template", parent.repo);
  appendOutput("ref", parent.ref);

  const workDir = localSource ? "" : mkdtempSync(join(tmpdir(), "template-sync-"));
  const sourceRoot = localSource || join(workDir, "source");
  try {
    if (!localSource) cloneSource(parent.repo, parent.ref, sourceRoot, token);
    const sourceConfig = loadConfig(sourceRoot);
    const destConfig = loadConfig(destRoot);
    const excludePatterns = localExcludePatterns(destConfig, parent.repo);
    if (destConfig.local_exclude.length > 0 && excludePatterns.length === 0) {
      console.log(`Ignoring local_exclude: it applies to ${destConfig.local_exclude_parent || "an unset local_exclude_parent"}, not ${parent.repo}`);
    }
    const prefix = sourceConfig.identity?.prefix ?? "";
    const [sourceOwner, sourceName] = parent.repo.split("/");
    const [destOwner, destName] = destRepo.split("/");
    const sourceId = identityFromRepo(sourceOwner, sourceName, prefix);
    const destId = identityFromRepo(destOwner, destName, prefix);
    const headSha = gitRevParse(sourceRoot, "HEAD");
    const ancestorSha = resolveAncestor(sourceRoot, destRoot, parent.repo, destConfig.source_sha);
    if (ancestorSha !== headSha && run(["git", "merge-base", "--is-ancestor", "HEAD", ancestorSha], {
      cwd: sourceRoot, check: false,
    }).status === 0) {
      console.log(`Template ${parent.ref} at ${headSha} is behind the integrated baseline ${ancestorSha}; waiting for the source branch to catch up. No files or sync state changed.`);
      appendOutput("changed", "false");
      return 0;
    }
    const files = selectedSourceFiles(sourceRoot, sourceConfig, ancestorSha);
    console.log(`Template delta: ${ancestorSha}..${headSha}`);

    console.log(`Source identity: ${JSON.stringify(sourceId)}`);
    console.log(`Dest identity: ${JSON.stringify(destId)}`);
    console.log(`Files to consider: ${files.length}`);

    const changedFiles = [];
    const conflicts = [];
    const lineConflicts = [];
    const binaryConflicts = [];
    const symlinks = [];
    const localExcluded = [];
    // Every path the config selects and local_exclude does not refuse, changed or not.
    const selected = [];
    for (const { relPath, strategy } of files) {
      const destRel = mapPath(relPath, sourceId, destId, sourceConfig);
      if (isLocallyExcluded(destRel, excludePatterns)) {
        localExcluded.push(destRel);
        console.log(`locally excluded: ${destRel}`);
        continue;
      }
      selected.push(destRel);
      const { changed, conflict, symlink } = applyFile({
        sourceRoot,
        destRoot,
        relPath,
        strategy,
        sourceId,
        destId,
        ancestorSha,
        config: sourceConfig,
      });
      if (changed) changedFiles.push(destRel);
      if (conflict === "markers") conflicts.push(destRel);
      else if (conflict === "line") lineConflicts.push(destRel);
      else if (conflict === "binary") binaryConflicts.push(destRel);
      if (symlink) symlinks.push(destRel);
    }

    const stateChanged = loadState(destRoot).sha !== headSha;
    if (!values["dry-run"]) writeState(destRoot, parent.repo, headSha);

    // A pull request is noise only when nothing in the delta could ever be applied:
    // every path is either unselected by the config or refused by local_exclude. As soon
    // as a selected path changed upstream, one is needed — even with no file to write,
    // because it carries the saved SHA the next delta is computed from.
    const needsPullRequest = changedFiles.length > 0
      || conflicts.length + binaryConflicts.length > 0
      || (selected.length > 0 && stateChanged);
    if (!needsPullRequest) {
      console.log(stateChanged
        ? "Only paths this repository never takes changed; no pull request to open"
        : "Already up to date");
      appendOutput("changed", "false");
      return 0;
    }

    console.log("Changed files:");
    for (const path of changedFiles) console.log(`  - ${path}`);
    if (conflicts.length > 0) {
      console.log("Conflicts:");
      for (const path of conflicts) console.log(`  - ${path}`);
    }
    if (lineConflicts.length > 0) {
      console.log("Merged line by line, check by hand:");
      for (const path of lineConflicts) console.log(`  - ${path}`);
    }
    if (binaryConflicts.length > 0) {
      console.log("Binary conflicts (kept this repository version):");
      for (const path of binaryConflicts) console.log(`  - ${path}`);
    }
    if (symlinks.length > 0) {
      console.log("Symlinks not synced:");
      for (const path of symlinks) console.log(`  - ${path}`);
    }
    if (values["dry-run"]) {
      console.log("Dry run: files were applied locally but no PR will be opened");
    }

    const fileList = changedFiles.map((path) => `- \`${path}\``).join("\n")
      || "- (nothing to write: this repository already has every selected change)";
    let body =
      `Automated sync from [\`${parent.repo}\`](https://github.com/${parent.repo}) ` +
      `(\`${parent.ref}\` @ \`${headSha.slice(0, 12)}\`).\n\n` +
      `Template delta: [\`${ancestorSha.slice(0, 12)}...${headSha.slice(0, 12)}\`](https://github.com/${parent.repo}/compare/${ancestorSha}...${headSha}).\n\n` +
      `Updated files:\n${fileList}\n`;
    if (changedFiles.length === 0) {
      body +=
        "\nNothing needed writing here, but the parent changed a path this repository takes. " +
        "This pull request advances the saved sync state only, so the next delta is computed from the right base.\n";
    }
    if (localExcluded.length > 0) {
      body +=
        "\nSkipped because this repo lists them in `local_exclude`:\n" +
        localExcluded.map((path) => `- \`${path}\``).join("\n") +
        "\n";
    }
    if (conflicts.length > 0) {
      body +=
        "\nThis PR contains 3-way merge conflicts in:\n" +
        conflicts.map((path) => `- \`${path}\``).join("\n") +
        "\nPlease resolve the conflict markers before merging.\n";
    }
    if (lineConflicts.length > 0) {
      body +=
        "\nThese files could not be merged by key, so they were merged line by line; check them by hand:\n" +
        lineConflicts.map((path) => `- \`${path}\``).join("\n") +
        "\n";
    }
    if (binaryConflicts.length > 0) {
      body +=
        "\nThe template changed files that cannot be merged, so this PR keeps the version this repository has:\n" +
        binaryConflicts.map((path) => `- \`${path}\``).join("\n") +
        "\n";
    }
    if (symlinks.length > 0) {
      body +=
        "\nNot synced because they are symlinks:\n" +
        symlinks.map((path) => `- \`${path}\``).join("\n") +
        "\n";
    }
    appendOutput("changed", "true");
    appendOutput("sha", headSha);
    appendOutput("title", `chore(template): sync from ${parent.repo}`);
    appendOutput("body", body);
    appendOutput("draft", conflicts.length + lineConflicts.length + binaryConflicts.length > 0 ? "true" : "false");
    return 0;
  } finally {
    if (workDir) rmSync(workDir, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main());
}
