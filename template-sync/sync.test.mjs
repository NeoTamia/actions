import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { main, resolveAncestor, resolveParent, syncPullRequestGuard } from "./sync.mjs";
import { STATE_PATH } from "./lib.mjs";

// The fixtures are throwaway repositories. A variable inherited from an enclosing git
// command (a hook, `git rebase -x`) would point their git calls at the real repository.
for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_PREFIX", "GIT_COMMON_DIR"]) {
  delete process.env[name];
}

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "template-sync-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, "source");
  const dest = join(root, "dest");
  const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).trim();
  const put = (cwd, path, text) => {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), text);
  };
  const commit = (cwd) => { git(cwd, "add", "."); git(cwd, "commit", "-qm", "fixture"); return git(cwd, "rev-parse", "HEAD"); };
  for (const cwd of [source, dest]) {
    mkdirSync(cwd);
    git(cwd, "init", "-q");
    git(cwd, "config", "user.name", "Test");
    git(cwd, "config", "user.email", "test@example.com");
  }
  const config = "three_way:\n  - '*.txt'\n  - 'binary/**'\nmerge_json:\n  - package.json\nmerge_toml:\n  - versions.toml\noverwrite:\n  - '*.bin'\n  - '*.sh'\n  - '*.cfg'\n";
  for (const cwd of [source, dest]) {
    put(cwd, ".github/template-sync.yml", config);
    put(cwd, "template.txt", "first\n\nsecond\n\nthird\n");
  }
  const base = commit(source);
  commit(dest);
  const sync = (...args) => main(["--source", source, "--dest", dest, "--dest-repo", "Acme/app", "--template-repo", "Acme/template", ...args]);
  const syncFrom = (repo, ...args) => main(["--source", source, "--dest", dest, "--dest-repo", "Acme/app", "--template-repo", repo, ...args]);
  return { root, source, dest, git, put, commit, base, sync, syncFrom };
}

/** `local_exclude` block for a destination config; patterns are literal globs here. */
function localExclude(parent, ...patterns) {
  return `local_exclude_parent: ${parent}\nlocal_exclude:\n${patterns.map((pattern) => `  - '${pattern}'\n`).join("")}`;
}

/** Keep GITHUB_OUTPUT isolated so a test can read the PR body the engine produces. */
function captureOutput(t, root) {
  const file = join(root, "github-output.txt");
  const previous = process.env.GITHUB_OUTPUT;
  process.env.GITHUB_OUTPUT = file;
  t.after(() => {
    if (previous === undefined) delete process.env.GITHUB_OUTPUT;
    else process.env.GITHUB_OUTPUT = previous;
  });
  return () => readFileSync(file, "utf8");
}

/** Collect what the engine logs, so excluded paths can be asserted. */
function captureLog(t) {
  const lines = [];
  t.mock.method(console, "log", (line) => {
    lines.push(String(line));
  });
  return () => lines.join("\n");
}

test("finds the original template tree across unrelated histories", (t) => {
  const f = fixture(t);
  f.put(f.dest, "custom.txt", "local\n"); f.commit(f.dest);
  f.put(f.source, "new.txt", "upstream\n"); f.commit(f.source);
  assert.equal(resolveAncestor(f.source, f.dest, "Acme/template"), f.base);
});

test("applies the cumulative delta, preserves local changes and is idempotent", (t) => {
  const f = fixture(t);
  f.put(f.dest, "app.txt", "first\n\nsecond\n\ncustom\n");
  rmSync(join(f.dest, "template.txt"));
  f.put(f.dest, "local.txt", "keep\n"); f.commit(f.dest);
  f.put(f.source, "template.txt", "updated\n\nsecond\n\nthird\n"); f.commit(f.source);
  f.put(f.source, "new.txt", "added\n"); const head = f.commit(f.source);
  assert.equal(f.sync(), 0);
  assert.equal(readFileSync(join(f.dest, "app.txt"), "utf8"), "updated\n\nsecond\n\ncustom\n");
  assert.equal(readFileSync(join(f.dest, "local.txt"), "utf8"), "keep\n");
  assert.equal(JSON.parse(readFileSync(join(f.dest, STATE_PATH))).sha, head);
  f.commit(f.dest);
  assert.equal(f.sync(), 0);
  assert.equal(f.git(f.dest, "status", "--porcelain"), "");
});

test("does not reintroduce unchanged files deleted locally", (t) => {
  const f = fixture(t);
  rmSync(join(f.dest, "template.txt")); f.commit(f.dest);
  f.put(f.source, "new.txt", "new\n"); f.commit(f.source);
  f.sync();
  assert.equal(existsSync(join(f.dest, "app.txt")), false);
});

test("applies upstream deletions and treats renames as delete/add", (t) => {
  const f = fixture(t);
  f.put(f.dest, "app.txt", readFileSync(join(f.dest, "template.txt")));
  rmSync(join(f.dest, "template.txt")); f.commit(f.dest);
  f.git(f.source, "mv", "template.txt", "renamed.txt"); f.commit(f.source);
  f.sync();
  assert.equal(existsSync(join(f.dest, "app.txt")), false);
  assert.equal(existsSync(join(f.dest, "renamed.txt")), true);
});

test("keeps real text conflicts visible", (t) => {
  const f = fixture(t);
  f.put(f.dest, "app.txt", "local\n\nsecond\n\nthird\n"); f.commit(f.dest);
  f.put(f.source, "template.txt", "upstream\n\nsecond\n\nthird\n"); f.commit(f.source);
  f.sync();
  assert.match(readFileSync(join(f.dest, "app.txt"), "utf8"), /<<<<<<< dest/);
});

test("requires a verified baseline instead of guessing HEAD^", (t) => {
  const f = fixture(t);
  f.git(f.dest, "checkout", "--orphan", "unrelated");
  f.put(f.dest, "custom.txt", "different root\n"); f.commit(f.dest);
  assert.throws(() => resolveAncestor(f.source, f.dest, "Acme/template"), /source_sha/);
  assert.equal(resolveAncestor(f.source, f.dest, "Acme/template", f.base), f.base);
});

test("a sync state inherited from another template is ignored, not fatal", (t) => {
  // GitHub copies .github/template-sync-state.json into every repo generated from a
  // template, so a plugin's state names its grandparent, not its parent.
  const f = fixture(t);
  const log = captureLog(t);
  f.put(f.dest, STATE_PATH, JSON.stringify({ template: "Acme/grandparent", sha: "0".repeat(40) }));
  f.commit(f.dest);
  assert.equal(resolveAncestor(f.source, f.dest, "Acme/template"), f.base);
  assert.match(log(), /Ignoring sync state from Acme\/grandparent/);
});

test("an inherited state syncs the generated repo on its first run", (t) => {
  const f = fixture(t);
  f.put(f.dest, STATE_PATH, JSON.stringify({ template: "Acme/grandparent", sha: "f".repeat(40) }));
  f.commit(f.dest);
  f.put(f.source, "new.txt", "upstream\n");
  const head = f.commit(f.source);
  assert.equal(f.sync(), 0);
  assert.equal(readFileSync(join(f.dest, "new.txt"), "utf8"), "upstream\n");
  assert.equal(JSON.parse(readFileSync(join(f.dest, STATE_PATH))).template, "Acme/template");
  assert.equal(JSON.parse(readFileSync(join(f.dest, STATE_PATH))).sha, head);
});

test("an inherited state falls back to source_sha", (t) => {
  const f = fixture(t);
  f.git(f.dest, "checkout", "--orphan", "generated");
  rmSync(join(f.dest, "template.txt"), { force: true });
  f.put(f.dest, "custom.txt", "different root\n");
  f.put(f.dest, STATE_PATH, JSON.stringify({ template: "Acme/grandparent", sha: "f".repeat(40) }));
  f.commit(f.dest);
  assert.equal(resolveAncestor(f.source, f.dest, "Acme/template", f.base), f.base);
});

test("an unusable saved baseline says to fix or delete the state file", (t) => {
  const f = fixture(t);
  f.put(f.dest, STATE_PATH, JSON.stringify({ template: "Acme/template", sha: "main" }));
  f.commit(f.dest);
  assert.throws(
    () => resolveAncestor(f.source, f.dest, "Acme/template", f.base),
    /template-sync-state\.json.*fix or delete/i,
  );
});

test("the parent sync state is never copied into the destination", (t) => {
  const f = fixture(t);
  // No exclude list at all, so only the hard-coded paths are refused.
  f.put(f.source, ".github/template-sync.yml", "exclude: []\nthree_way:\n  - '.github/**'\n");
  f.put(f.source, STATE_PATH, JSON.stringify({ template: "Acme/other", sha: f.base }));
  f.commit(f.source);
  assert.equal(f.sync("--dry-run"), 0);
  assert.equal(existsSync(join(f.dest, STATE_PATH)), false);
  // The identity substitution would name it .github/app-sync-state.json on this side.
  assert.equal(existsSync(join(f.dest, ".github/app-sync-state.json")), false);
});

test("dry run leaves sync state untouched", (t) => {
  const f = fixture(t);
  f.put(f.source, "new.txt", "new\n"); f.commit(f.source);
  f.sync("--dry-run");
  assert.equal(existsSync(join(f.dest, STATE_PATH)), false);
  assert.equal(existsSync(join(f.dest, "new.txt")), true);
});

test("JSON and TOML only apply changed upstream lines, preserving local keys", (t) => {
  const f = fixture(t);
  for (const cwd of [f.source, f.dest]) {
    f.put(cwd, "package.json", '{\n  "version": "1",\n  "name": "app",\n  "private": true,\n  "custom": false\n}\n');
    f.put(cwd, "versions.toml", '[versions]\na = "1"\nb = "1"\nc = "1"\nlocal = "1"\n');
  }
  const baseline = f.commit(f.source); f.commit(f.dest);
  f.put(f.dest, STATE_PATH, JSON.stringify({ template: "Acme/template", sha: baseline }));
  f.put(f.dest, "package.json", readFileSync(join(f.dest, "package.json"), "utf8").replace('"custom": false', '"custom": true'));
  f.put(f.dest, "versions.toml", readFileSync(join(f.dest, "versions.toml"), "utf8").replace('local = "1"', 'local = "custom"'));
  f.commit(f.dest);
  f.put(f.source, "package.json", readFileSync(join(f.source, "package.json"), "utf8").replace('"version": "1"', '"version": "2"'));
  f.put(f.source, "versions.toml", readFileSync(join(f.source, "versions.toml"), "utf8").replace('a = "1"', 'a = "2"'));
  f.commit(f.source); f.sync();
  assert.deepEqual(JSON.parse(readFileSync(join(f.dest, "package.json"))), { version: "2", name: "app", private: true, custom: true });
  assert.match(readFileSync(join(f.dest, "versions.toml"), "utf8"), /a = "2"/);
  assert.match(readFileSync(join(f.dest, "versions.toml"), "utf8"), /local = "custom"/);
});

test("a structured file deleted here and changed upstream is a conflict, not a silent restore", (t) => {
  const f = fixture(t);
  for (const cwd of [f.source, f.dest]) {
    f.put(cwd, "package.json", '{\n  "a": 1\n}\n');
    f.put(cwd, "versions.toml", '[versions]\na = "1"\n');
  }
  const baseline = f.commit(f.source); f.commit(f.dest);
  f.put(f.dest, STATE_PATH, JSON.stringify({ template: "Acme/template", sha: baseline }));
  rmSync(join(f.dest, "package.json")); rmSync(join(f.dest, "versions.toml"));
  f.commit(f.dest);
  f.put(f.source, "package.json", '{\n  "a": 2\n}\n');
  f.put(f.source, "versions.toml", '[versions]\na = "2"\n');
  f.commit(f.source);
  const output = captureOutput(t, f.root);
  assert.equal(f.sync(), 0);
  assert.match(output(), /draft=true/);
  for (const file of ["package.json", "versions.toml"]) {
    assert.match(readFileSync(join(f.dest, file), "utf8"), /^<<<<<<< /m);
  }
});

test("merge_toml keeps adjacent keys bumped on each side", (t) => {
  const f = fixture(t);
  const baseline = '[versions]\nkotlin = "1"\nshadow = "1"\n';
  for (const cwd of [f.source, f.dest]) f.put(cwd, "versions.toml", baseline);
  const base = f.commit(f.source); f.commit(f.dest);
  f.put(f.dest, STATE_PATH, JSON.stringify({ template: "Acme/template", sha: base }));
  f.put(f.dest, "versions.toml", '[versions]\nkotlin = "2"\nshadow = "1"\n'); f.commit(f.dest);
  f.put(f.source, "versions.toml", '[versions]\nkotlin = "1"\nshadow = "2"\n'); f.commit(f.source);
  const output = captureOutput(t, f.root);
  assert.equal(f.sync(), 0);
  assert.equal(readFileSync(join(f.dest, "versions.toml"), "utf8"), '[versions]\nkotlin = "2"\nshadow = "2"\n');
  assert.doesNotMatch(output(), /conflict/i);
});

test("merge_toml never writes the same key twice", (t) => {
  const f = fixture(t);
  const ancestor = '[versions]\nkotlin = "1"\nshadow = "1"\n';
  for (const cwd of [f.source, f.dest]) f.put(cwd, "versions.toml", ancestor);
  const base = f.commit(f.source); f.commit(f.dest);
  f.put(f.dest, STATE_PATH, JSON.stringify({ template: "Acme/template", sha: base }));
  f.put(f.dest, "versions.toml", '[versions]\nkotlin = "1"\npaper = "1"\nshadow = "1"\n'); f.commit(f.dest);
  f.put(f.source, "versions.toml", '[versions]\nkotlin = "1"\nshadow = "1"\npaper = "2"\n'); f.commit(f.source);
  const output = captureOutput(t, f.root);
  assert.equal(f.sync(), 0);
  const text = readFileSync(join(f.dest, "versions.toml"), "utf8");
  assert.match(text, /<<<<<<< dest/);
  // One copy per side of the markers, not three: a duplicate key is invalid TOML.
  assert.equal(text.match(/^paper = /gm).length, 2);
  assert.match(output(), /3-way merge conflicts/);
});

test("merge_json merges both sides' keys without a line conflict", (t) => {
  const f = fixture(t);
  const ancestor = '{\n  "deps": {\n    "a": "1",\n    "b": "1"\n  }\n}\n';
  for (const cwd of [f.source, f.dest]) f.put(cwd, "package.json", ancestor);
  const base = f.commit(f.source); f.commit(f.dest);
  f.put(f.dest, STATE_PATH, JSON.stringify({ template: "Acme/template", sha: base }));
  f.put(f.dest, "package.json", '{\n  "deps": {\n    "a": "2",\n    "b": "1"\n  }\n}\n'); f.commit(f.dest);
  f.put(f.source, "package.json", '{\n  "deps": {\n    "a": "1",\n    "b": "2"\n  }\n}\n'); f.commit(f.source);
  const output = captureOutput(t, f.root);
  assert.equal(f.sync(), 0);
  assert.deepEqual(JSON.parse(readFileSync(join(f.dest, "package.json"), "utf8")), { deps: { a: "2", b: "2" } });
  assert.doesNotMatch(output(), /conflict/i);
});

test("merge_json falls back to the line merge and reports a conflicting key", (t) => {
  const f = fixture(t);
  const ancestor = '{\n  "a": "1"\n}\n';
  for (const cwd of [f.source, f.dest]) f.put(cwd, "package.json", ancestor);
  const base = f.commit(f.source); f.commit(f.dest);
  f.put(f.dest, STATE_PATH, JSON.stringify({ template: "Acme/template", sha: base }));
  f.put(f.dest, "package.json", '{\n  "a": "2"\n}\n'); f.commit(f.dest);
  f.put(f.source, "package.json", '{\n  "a": "3"\n}\n'); f.commit(f.source);
  const output = captureOutput(t, f.root);
  assert.equal(f.sync(), 0);
  assert.match(readFileSync(join(f.dest, "package.json"), "utf8"), /<<<<<<< dest/);
  assert.match(output(), /3-way merge conflicts/);
});

test("overwrite takes the parent copy instead of merging", (t) => {
  const f = fixture(t);
  for (const cwd of [f.source, f.dest]) f.put(cwd, "app.cfg", "parent v1\n");
  const base = f.commit(f.source); f.commit(f.dest);
  f.put(f.dest, STATE_PATH, JSON.stringify({ template: "Acme/template", sha: base }));
  f.put(f.dest, "app.cfg", "local\n"); f.commit(f.dest);
  f.put(f.source, "app.cfg", "parent v2\n"); f.commit(f.source);
  assert.equal(f.sync(), 0);
  assert.equal(readFileSync(join(f.dest, "app.cfg"), "utf8"), "parent v2\n");
});

test("a diverged binary file keeps the destination copy and does not stop the sync", (t) => {
  const f = fixture(t);
  const blob = (text) => Buffer.concat([Buffer.from(`${text}\n`), Buffer.from([0, 1, 2])]);
  const putBin = (cwd, text) => {
    mkdirSync(join(cwd, "binary"), { recursive: true });
    writeFileSync(join(cwd, "binary/blob.dat"), blob(text));
  };
  for (const cwd of [f.source, f.dest]) putBin(cwd, "v1");
  const base = f.commit(f.source); f.commit(f.dest);
  f.put(f.dest, STATE_PATH, JSON.stringify({ template: "Acme/template", sha: base }));
  putBin(f.dest, "local"); f.commit(f.dest);
  putBin(f.source, "v2");
  f.put(f.source, "new.txt", "upstream\n");
  f.commit(f.source);
  const output = captureOutput(t, f.root);
  const log = captureLog(t);
  assert.equal(f.sync(), 0);
  assert.equal(readFileSync(join(f.dest, "binary/blob.dat")).equals(blob("local")), true);
  // The rest of the delta still lands.
  assert.equal(readFileSync(join(f.dest, "new.txt"), "utf8"), "upstream\n");
  assert.match(log(), /binary conflict in binary\/blob\.dat/i);
  assert.match(output(), /blob\.dat/);
});

test("an added script keeps its executable bit", (t) => {
  const f = fixture(t);
  f.put(f.source, "tool.sh", "#!/bin/sh\necho hi\n");
  chmodSync(join(f.source, "tool.sh"), 0o755);
  f.commit(f.source);
  assert.equal(f.sync(), 0);
  assert.equal(statSync(join(f.dest, "tool.sh")).mode & 0o777, 0o755);
});

test("a binary conflict alone still opens a pull request", (t) => {
  const f = fixture(t);
  const blob = (text) => Buffer.concat([Buffer.from(`${text}\n`), Buffer.from([0, 1, 2])]);
  const putBin = (cwd, text) => {
    mkdirSync(join(cwd, "binary"), { recursive: true });
    writeFileSync(join(cwd, "binary/blob.dat"), blob(text));
  };
  for (const cwd of [f.source, f.dest]) putBin(cwd, "v1");
  const base = f.commit(f.source); f.commit(f.dest);
  f.put(f.dest, STATE_PATH, JSON.stringify({ template: "Acme/template", sha: base }));
  putBin(f.dest, "local"); f.commit(f.dest);
  putBin(f.source, "v2"); f.commit(f.source);
  const output = captureOutput(t, f.root);
  assert.equal(f.sync(), 0);
  // Nothing else changed, but a conflict a human must look at is not "already up to date".
  assert.match(output(), /changed=true/);
  assert.match(output(), /blob\.dat/);
  assert.match(output(), /draft=true/);
});

test("a mode-only change is applied", (t) => {
  const f = fixture(t);
  f.put(f.source, "tool.sh", "#!/bin/sh\necho hi\n");
  chmodSync(join(f.source, "tool.sh"), 0o755);
  f.commit(f.source);
  assert.equal(f.sync(), 0);
  assert.equal(statSync(join(f.dest, "tool.sh")).mode & 0o777, 0o755);

  chmodSync(join(f.source, "tool.sh"), 0o644);
  f.commit(f.source);
  const output = captureOutput(t, f.root);
  assert.equal(f.sync(), 0);
  assert.equal(statSync(join(f.dest, "tool.sh")).mode & 0o777, 0o644);
  assert.match(output(), /changed=true/);
});

test("a mode-only change upstream keeps this repository's content", (t) => {
  const f = fixture(t);
  f.put(f.source, "tool.sh", "#!/bin/sh\necho hi\n");
  f.commit(f.source);
  assert.equal(f.sync(), 0);
  f.put(f.dest, "tool.sh", "#!/bin/sh\necho local\n");
  f.commit(f.dest);

  chmodSync(join(f.source, "tool.sh"), 0o755);
  f.commit(f.source);
  assert.equal(f.sync(), 0);
  // `tool.sh` is an overwrite file, yet only the bit moved upstream, not the content.
  assert.equal(readFileSync(join(f.dest, "tool.sh"), "utf8"), "#!/bin/sh\necho local\n");
  assert.equal(statSync(join(f.dest, "tool.sh")).mode & 0o111, 0o111);
});

test("an executable bit set here survives a content update", (t) => {
  const f = fixture(t);
  f.put(f.source, "run.txt", "one\n");
  f.commit(f.source);
  assert.equal(f.sync(), 0);
  chmodSync(join(f.dest, "run.txt"), 0o755);
  f.commit(f.dest);

  f.put(f.source, "run.txt", "two\n");
  f.commit(f.source);
  assert.equal(f.sync(), 0);
  assert.equal(readFileSync(join(f.dest, "run.txt"), "utf8"), "two\n");
  assert.equal(statSync(join(f.dest, "run.txt")).mode & 0o111, 0o111);
});

test("a JSON fallback without markers is not reported as conflict markers", (t) => {
  const f = fixture(t);
  const ancestor = '{\n  "a": "1",\n  "b": "1",\n  "c": "1",\n  "d": "1"\n}\n';
  for (const cwd of [f.source, f.dest]) f.put(cwd, "package.json", ancestor);
  const base = f.commit(f.source); f.commit(f.dest);
  f.put(f.dest, STATE_PATH, JSON.stringify({ template: "Acme/template", sha: base }));
  f.put(f.dest, "package.json", '{\n  "a": "1",\n  "b": "1",\n  "x": "2",\n  "c": "1",\n  "d": "1"\n}\n'); f.commit(f.dest);
  f.put(f.source, "package.json", '{\n  "a": "1",\n  "b": "1",\n  "c": "1",\n  "d": "1",\n  "x": "3"\n}\n'); f.commit(f.source);
  const output = captureOutput(t, f.root);
  assert.equal(f.sync(), 0);
  const text = readFileSync(join(f.dest, "package.json"), "utf8");
  assert.doesNotMatch(text, /<<<<<<< /);
  assert.match(output(), /line by line/i);
  assert.doesNotMatch(output(), /resolve the conflict markers/);
  assert.match(output(), /draft=true/);
});

test("a symlink in the parent is reported, not written as a regular file", (t) => {
  const f = fixture(t);
  symlinkSync("template.txt", join(f.source, "alias.txt"));
  f.commit(f.source);
  const log = captureLog(t);
  assert.equal(f.sync(), 0);
  assert.equal(existsSync(join(f.dest, "alias.txt")), false);
  assert.match(log(), /symlink.*alias\.txt/i);
});

for (const scenario of [
  { name: "prefers main by default", config: "", ref: "main", branch: "main" },
  { name: "keeps explicit dev preference", config: "prefer_branch: dev\n", ref: "dev", branch: "dev" },
  { name: "uses configured source ref directly", config: "source_ref: release/v1\n", ref: "release/v1" },
  { name: "workflow source ref overrides config", config: "source_ref: dev\n", override: "main", ref: "main" },
  { name: "falls back to template default when main is absent", config: "", missing: true, ref: "trunk", branch: "main" },
]) {
  test(`source branch: ${scenario.name}`, (t) => {
    const f = fixture(t);
    f.put(f.dest, ".github/template-sync.yml", `source: Acme/template\n${scenario.config}`);
    const calls = [];
    const api = (args) => {
      calls.push(args[1]);
      if (args[1].includes("/branches/")) return scenario.missing ? null : { name: scenario.branch };
      return { default_branch: "trunk" };
    };
    assert.deepEqual(resolveParent(f.dest, "Acme/app", "token", scenario.override, api), { repo: "Acme/template", ref: scenario.ref });
    assert.deepEqual(calls, scenario.branch
      ? [`repos/Acme/template/branches/${scenario.branch}`, ...(scenario.missing ? ["repos/Acme/template"] : [])]
      : []);
  });
}

test("waits for an older source branch without reverting files or state, then resumes", (t) => {
  const f = fixture(t);
  f.put(f.source, "new.txt", "integrated\n");
  const integrated = f.commit(f.source);
  f.sync(); f.commit(f.dest);
  const state = readFileSync(join(f.dest, STATE_PATH), "utf8");
  f.git(f.source, "checkout", "--detach", f.base);
  for (const args of [[], ["--dry-run"]]) {
    assert.equal(f.sync(...args), 0);
    assert.equal(readFileSync(join(f.dest, STATE_PATH), "utf8"), state);
    assert.equal(readFileSync(join(f.dest, "new.txt"), "utf8"), "integrated\n");
    assert.equal(f.git(f.dest, "status", "--porcelain"), "");
  }
  f.git(f.source, "checkout", "--detach", integrated);
  f.put(f.source, "new.txt", "next release\n");
  const next = f.commit(f.source);
  assert.equal(f.sync(), 0);
  assert.equal(readFileSync(join(f.dest, "new.txt"), "utf8"), "next release\n");
  assert.equal(JSON.parse(readFileSync(join(f.dest, STATE_PATH))).sha, next);
});

test("rejects divergent template histories without changing the destination", (t) => {
  const f = fixture(t);
  f.put(f.source, "new.txt", "integrated\n"); f.commit(f.source);
  f.sync(); f.commit(f.dest);
  f.git(f.source, "checkout", "--detach", f.base);
  f.put(f.source, "other.txt", "divergent\n"); f.commit(f.source);
  assert.throws(() => f.sync(), /history has diverged/);
  assert.equal(f.git(f.dest, "status", "--porcelain"), "");
});

test("local_exclude keeps new parent files out of the child for good", (t) => {
  const f = fixture(t);
  const output = captureOutput(t, f.root);
  const log = captureLog(t);
  f.put(f.dest, ".github/template-sync.yml", localExclude("Acme/template", "protected.txt")); f.commit(f.dest);
  f.put(f.source, "protected.txt", "upstream\n");
  const head = f.commit(f.source);
  assert.equal(f.sync(), 0);
  assert.equal(existsSync(join(f.dest, "protected.txt")), false);
  assert.equal(JSON.parse(readFileSync(join(f.dest, STATE_PATH))).sha, head);
  assert.match(log(), /locally excluded: protected\.txt/);
  // Nothing but the saved SHA moved, so there is no pull request to open.
  assert.match(output(), /changed=false/);
  assert.doesNotMatch(output(), /Updated files/);
  assert.match(log(), /no pull request/i);
  f.commit(f.dest);
  assert.equal(f.sync(), 0);
  assert.equal(existsSync(join(f.dest, "protected.txt")), false);
  assert.equal(f.git(f.dest, "status", "--porcelain"), "");
});

test("a state-only delta never opens a pull request", (t) => {
  const f = fixture(t);
  const output = captureOutput(t, f.root);
  f.put(f.dest, ".github/template-sync.yml", localExclude("Acme/template", "app.txt")); f.commit(f.dest);
  f.put(f.source, "template.txt", "updated\n\nsecond\n\nthird\n");
  const head = f.commit(f.source);
  assert.equal(f.sync(), 0);
  assert.equal(existsSync(join(f.dest, "app.txt")), false);
  assert.match(output(), /changed=false/);
  assert.doesNotMatch(output(), /^title=/m);
  // The state still advances, so the same delta is not recomputed forever.
  assert.equal(JSON.parse(readFileSync(join(f.dest, STATE_PATH))).sha, head);
});

/** A fake `gh` on PATH, so the guard is exercised through the real `ghJson`. */
function fakeGh(t, { commits = [], pullRequest = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "fake-gh-"));
  const calls = join(dir, "calls");
  const file = join(dir, "gh");
  const pullRequests = pullRequest ? [{ number: 29, url: "https://github.com/Acme/app/pull/29" }] : [];
  // `cat`, not `echo`: dash's echo turns a `\n` escape into a raw newline, which is
  // invalid inside a JSON string.
  writeFileSync(join(dir, "pulls.json"), JSON.stringify(pullRequests));
  writeFileSync(join(dir, "commits.json"), JSON.stringify(commits));
  writeFileSync(file, `#!/bin/sh
echo "$@" >> "${calls}"
case "$1 $2" in
  "pr list") cat "${join(dir, "pulls.json")}" ;;
  "api repos/Acme/app/pulls/29/commits?per_page=100") cat "${join(dir, "commits.json")}" ;;
  *) echo "unexpected: $*" >&2; exit 1 ;;
esac
`);
  chmodSync(file, 0o755);
  const previousPath = process.env.PATH;
  process.env.PATH = `${dir}:${previousPath}`;
  t.after(() => {
    process.env.PATH = previousPath;
    rmSync(dir, { recursive: true, force: true });
  });
  return () => (existsSync(calls) ? readFileSync(calls, "utf8") : "");
}

const BOT_AUTHOR = {
  name: "github-actions[bot]",
  email: "41898282+github-actions[bot]@users.noreply.github.com",
};
const HUMAN_AUTHOR = {
  name: "alwyn974",
  email: "47529956+alwyn974@users.noreply.github.com",
};
const commitBy = (author, message = "chore(template): sync from Acme/template") => ({
  sha: "0".repeat(40),
  commit: { author, message },
});

/** Capture the job summary the engine writes for a blocked sync. */
function captureSummary(t, root) {
  const file = join(root, "job-summary.md");
  const previous = process.env.GITHUB_STEP_SUMMARY;
  process.env.GITHUB_STEP_SUMMARY = file;
  t.after(() => {
    if (previous === undefined) delete process.env.GITHUB_STEP_SUMMARY;
    else process.env.GITHUB_STEP_SUMMARY = previous;
  });
  return () => (existsSync(file) ? readFileSync(file, "utf8") : "");
}

test("the guard reads an open sync pull request through the real gh", (t) => {
  const calls = fakeGh(t, { commits: [commitBy(BOT_AUTHOR)] });
  assert.deepEqual(syncPullRequestGuard({ destRepo: "Acme/app", token: "t" }), { skip: false });
  assert.doesNotMatch(calls(), /api user/);
});

test("a human-authored commit on the open sync pull request blocks the sync", (t) => {
  fakeGh(t, { commits: [commitBy(BOT_AUTHOR), commitBy(HUMAN_AUTHOR)] });
  const guard = syncPullRequestGuard({ destRepo: "Acme/app", token: "t" });
  assert.equal(guard.skip, true);
  assert.match(guard.reason, /pull\/29/);
});

test("a co-authored-by trailer does not make a bot commit human", (t) => {
  fakeGh(t, {
    commits: [commitBy(BOT_AUTHOR, "chore(template): sync from Acme/template\n\nCo-authored-by: alwyn974 <47529956+alwyn974@users.noreply.github.com>\n")],
  });
  assert.deepEqual(syncPullRequestGuard({ destRepo: "Acme/app", token: "t" }), { skip: false });
});

test("a full page of bot commits blocks the sync: the next page is unread", (t) => {
  fakeGh(t, { commits: Array.from({ length: 100 }, () => commitBy(BOT_AUTHOR)) });
  const guard = syncPullRequestGuard({ destRepo: "Acme/app", token: "t" });
  assert.equal(guard.skip, true);
  assert.match(guard.reason, /100 commits/);
});

test("GITHUB_ACTOR never decides whose commit it is", (t) => {
  process.env.GITHUB_ACTOR = "alwyn974";
  t.after(() => delete process.env.GITHUB_ACTOR);
  fakeGh(t, { commits: [commitBy(HUMAN_AUTHOR)] });
  assert.equal(syncPullRequestGuard({ destRepo: "Acme/app", token: "t" }).skip, true);
});

test("the guard skips a pull request it cannot read", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "fake-gh-broken-"));
  const file = join(dir, "gh");
  writeFileSync(file, `#!/bin/sh
case "$1 $2" in
  "pr list") echo '[{"number":29,"url":"https://github.com/Acme/app/pull/29"}]' ;;
  *) echo "HTTP 502" >&2; exit 1 ;;
esac
`);
  chmodSync(file, 0o755);
  const previousPath = process.env.PATH;
  process.env.PATH = `${dir}:${previousPath}`;
  t.after(() => {
    process.env.PATH = previousPath;
    rmSync(dir, { recursive: true, force: true });
  });
  const guard = syncPullRequestGuard({ destRepo: "Acme/app", token: "t" });
  assert.equal(guard.skip, true);
  assert.match(guard.reason, /could not read|pull\/29/i);
});

test("the guard skips when it cannot list the open pull requests", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "fake-gh-list-broken-"));
  const file = join(dir, "gh");
  writeFileSync(file, `#!/bin/sh
echo "HTTP 502" >&2; exit 1
`);
  chmodSync(file, 0o755);
  const previousPath = process.env.PATH;
  process.env.PATH = `${dir}:${previousPath}`;
  t.after(() => {
    process.env.PATH = previousPath;
    rmSync(dir, { recursive: true, force: true });
  });
  const guard = syncPullRequestGuard({ destRepo: "Acme/app", token: "t" });
  assert.equal(guard.skip, true);
  assert.match(guard.reason, /could not list/i);
});

test("a blocked sync warns, writes the job summary and changes nothing", (t) => {
  const f = fixture(t);
  fakeGh(t, { commits: [commitBy(HUMAN_AUTHOR)] });
  const log = captureLog(t);
  const summary = captureSummary(t, f.root);
  const output = captureOutput(t, f.root);
  f.put(f.source, "new.txt", "upstream\n"); f.commit(f.source);
  assert.equal(main(["--source", f.source, "--dest", f.dest, "--dest-repo", "Acme/app", "--template-repo", "Acme/template", "--token", "t"]), 0);
  assert.equal(existsSync(join(f.dest, "new.txt")), false);
  assert.match(log(), /::warning::.*pull\/29/);
  assert.match(summary(), /pull\/29/);
  assert.match(output(), /changed=false/);
});

test("an open sync pull request with only bot commits lets the sync run", (t) => {
  const f = fixture(t);
  fakeGh(t, { commits: [commitBy(BOT_AUTHOR)] });
  f.put(f.source, "new.txt", "upstream\n"); f.commit(f.source);
  assert.equal(main(["--source", f.source, "--dest", f.dest, "--dest-repo", "Acme/app", "--template-repo", "Acme/template", "--token", "t"]), 0);
  assert.equal(readFileSync(join(f.dest, "new.txt"), "utf8"), "upstream\n");
});

test("a bump the child already has advances the state instead of a later false conflict", (t) => {
  const f = fixture(t);
  const baseline = '[versions]\nkotlin = "1"\npaper = "1"\n';
  for (const cwd of [f.source, f.dest]) f.put(cwd, "versions.toml", baseline);
  const base = f.commit(f.source); f.commit(f.dest);
  f.put(f.dest, STATE_PATH, JSON.stringify({ template: "Acme/template", sha: base }));
  // Both sides' Renovate bump kotlin to 2: the child reaches the value first.
  f.put(f.dest, "versions.toml", '[versions]\nkotlin = "2"\npaper = "1"\n'); f.commit(f.dest);
  f.put(f.source, "versions.toml", '[versions]\nkotlin = "2"\npaper = "1"\n'); f.commit(f.source);
  const output = captureOutput(t, f.root);
  assert.equal(f.sync(), 0);
  // Nothing to write, but the saved SHA must advance: otherwise the next delta
  // starts from kotlin 1 and turns the parent's 3 into a conflict.
  assert.match(output(), /changed=true/);
  assert.match(output(), /saved sync state|state/i);
  f.commit(f.dest);
  f.put(f.source, "versions.toml", '[versions]\nkotlin = "3"\npaper = "1"\n'); f.commit(f.source);
  assert.equal(f.sync(), 0);
  assert.equal(readFileSync(join(f.dest, "versions.toml"), "utf8"), '[versions]\nkotlin = "3"\npaper = "1"\n');
});

test("a delta that only touches unselected paths still opens no pull request", (t) => {
  const f = fixture(t);
  const output = captureOutput(t, f.root);
  // `.github/workflows/**` is hard-excluded, so this delta selects nothing.
  f.put(f.source, ".github/workflows/build.yml", "name: build\n");
  f.commit(f.source);
  assert.equal(f.sync(), 0);
  assert.match(output(), /changed=false/);
});

test("local_exclude keeps a three-way file the parent rewrote", (t) => {
  const f = fixture(t);
  const local = "dependencies {\n    implementation(libs.shadowGradlePlugin)\n}\n";
  for (const cwd of [f.source, f.dest]) f.put(cwd, "buildSrc/build.gradle.kts", local);
  f.commit(f.dest);
  f.put(f.source, ".github/template-sync.yml", "three_way:\n  - buildSrc/build.gradle.kts\n");
  const baseline = f.commit(f.source);
  f.put(f.dest, STATE_PATH, JSON.stringify({ template: "Acme/template", sha: baseline }));
  f.put(f.dest, ".github/template-sync.yml", localExclude("Acme/template", "buildSrc/build.gradle.kts")); f.commit(f.dest);
  f.put(
    f.source,
    "buildSrc/build.gradle.kts",
    "dependencies {\n    implementation(libs.shadowGradlePlugin)\n    implementation(libs.versionCheckerGradlePlugin)\n}\n",
  );
  f.commit(f.source);
  f.sync();
  assert.equal(readFileSync(join(f.dest, "buildSrc/build.gradle.kts"), "utf8"), local);
});

test("local_exclude keeps a merge_toml file when the parent bumps a shared key", (t) => {
  const f = fixture(t);
  const local = '[versions]\nkotlin = "1.0.0"\npaperweight = "2.0.0"\n';
  for (const cwd of [f.source, f.dest]) f.put(cwd, "gradle/libs.versions.toml", local);
  f.commit(f.dest);
  f.put(f.source, ".github/template-sync.yml", "merge_toml:\n  - gradle/libs.versions.toml\n");
  const baseline = f.commit(f.source);
  f.put(f.dest, STATE_PATH, JSON.stringify({ template: "Acme/template", sha: baseline }));
  f.put(f.dest, ".github/template-sync.yml", localExclude("Acme/template", "gradle/libs.versions.toml")); f.commit(f.dest);
  f.put(f.source, "gradle/libs.versions.toml", '[versions]\nkotlin = "2.0.0"\npaperweight = "2.0.0"\n');
  f.commit(f.source);
  f.sync();
  assert.equal(readFileSync(join(f.dest, "gradle/libs.versions.toml"), "utf8"), local);
});

test("local_exclude keeps a file the parent deleted", (t) => {
  const f = fixture(t);
  f.put(f.dest, "app.txt", "first\n\nsecond\n\nthird\n"); f.commit(f.dest);
  f.put(f.dest, ".github/template-sync.yml", localExclude("Acme/template", "app.txt")); f.commit(f.dest);
  rmSync(join(f.source, "template.txt")); f.commit(f.source);
  f.sync();
  assert.equal(readFileSync(join(f.dest, "app.txt"), "utf8"), "first\n\nsecond\n\nthird\n");
});

test("local_exclude matches the destination path after identity mapping", (t) => {
  const f = fixture(t);
  const sourcePath = "buildSrc/src/main/kotlin/neotamia-kotlin-provided.gradle.kts";
  const destPath = "buildSrc/src/main/kotlin/plugintemplate-kotlin-provided.gradle.kts";
  const local = "plugins {\n    kotlin(\"jvm\")\n    `maven-publish`\n}\n";
  f.put(f.source, sourcePath, "plugins {\n    kotlin(\"jvm\")\n}\n");
  f.put(f.dest, destPath, local); f.commit(f.dest);
  f.put(
    f.source,
    ".github/template-sync.yml",
    'identity:\n  extra:\n    neotamia-kotlin-provided: "{slug}-kotlin-provided"\nthree_way:\n  - buildSrc/src/main/kotlin/*-kotlin-provided.gradle.kts\n',
  );
  const baseline = f.commit(f.source);
  f.put(f.dest, STATE_PATH, JSON.stringify({ template: "NeoTamia/kotlin-template", sha: baseline }));
  f.put(f.dest, ".github/template-sync.yml", localExclude("NeoTamia/kotlin-template", destPath)); f.commit(f.dest);
  f.put(f.source, sourcePath, "plugins {\n    kotlin(\"jvm\")\n    `java-library`\n}\n");
  f.commit(f.source);
  const args = ["--source", f.source, "--dest", f.dest, "--dest-repo", "NeoTamia/plugin-template", "--template-repo", "NeoTamia/kotlin-template"];
  assert.equal(main(args), 0);
  assert.equal(readFileSync(join(f.dest, destPath), "utf8"), local);
});

test("the destination exclude never governs what it receives", (t) => {
  const f = fixture(t);
  f.put(f.dest, "app.txt", "first\n\nsecond\n\nthird\n"); f.commit(f.dest);
  f.put(f.dest, ".github/template-sync.yml", "exclude:\n  - '*.txt'\n"); f.commit(f.dest);
  f.put(f.source, "template.txt", "updated\n\nsecond\n\nthird\n"); f.commit(f.source);
  f.sync();
  assert.equal(readFileSync(join(f.dest, "app.txt"), "utf8"), "updated\n\nsecond\n\nthird\n");
});

test("a single local_exclude pattern no longer crashes the sync", (t) => {
  const f = fixture(t);
  f.put(f.dest, "app.txt", "first\n\nsecond\n\nthird\n"); f.commit(f.dest);
  f.put(f.dest, ".github/template-sync.yml", "local_exclude_parent: Acme/template\nlocal_exclude: app.txt\n");
  f.commit(f.dest);
  f.put(f.source, "template.txt", "updated\n\nsecond\n\nthird\n"); f.commit(f.source);
  assert.equal(f.sync(), 0);
  assert.equal(readFileSync(join(f.dest, "app.txt"), "utf8"), "first\n\nsecond\n\nthird\n");
});

test("the same local_exclude blocks only the parent it names", (t) => {
  // GitHub copies .github/template-sync.yml into every generated repo, so a plugin
  // made from plugin-template inherits the list while its own parent changes.
  const config = "three_way:\n  - 'lib/**'\n" + localExclude("Acme/template", "lib/build.kts");
  for (const [parent, kept] of [["Acme/template", "shadow 1\n"], ["Acme/plugin-template", "shadow 2\n"]]) {
    const f = fixture(t);
    for (const cwd of [f.source, f.dest]) {
      f.put(cwd, ".github/template-sync.yml", config);
      f.put(cwd, "lib/build.kts", "shadow 1\n");
    }
    const baseline = f.commit(f.source);
    f.put(f.dest, STATE_PATH, JSON.stringify({ template: parent, sha: baseline })); f.commit(f.dest);
    f.put(f.source, "lib/build.kts", "shadow 2\n"); f.commit(f.source);
    const log = captureLog(t);
    assert.equal(f.syncFrom(parent), 0);
    assert.equal(readFileSync(join(f.dest, "lib/build.kts"), "utf8"), kept);
    if (parent === "Acme/plugin-template") assert.match(log(), /Ignoring local_exclude/);
  }
});

test("an upstream path pattern does not block a different destination file", (t) => {
  const f = fixture(t);
  f.put(f.dest, "app.txt", "first\n\nsecond\n\nthird\n"); f.commit(f.dest);
  // `template.txt` is the parent path; on this side the same file is app.txt.
  f.put(f.dest, ".github/template-sync.yml", localExclude("Acme/template", "template.txt")); f.commit(f.dest);
  f.put(f.source, "template.txt", "updated\n\nsecond\n\nthird\n"); f.commit(f.source);
  f.sync();
  assert.equal(readFileSync(join(f.dest, "app.txt"), "utf8"), "updated\n\nsecond\n\nthird\n");
});

test("a name-only pattern keeps a renamed parent file out", (t) => {
  const f = fixture(t);
  f.put(f.source, ".github/template-sync.yml", "three_way:\n  - 'lib/**'\n");
  f.put(f.source, "lib/Check.kt", "upstream\n");
  const baseline = f.commit(f.source);
  f.put(f.dest, STATE_PATH, JSON.stringify({ template: "Acme/template", sha: baseline }));
  f.put(f.dest, ".github/template-sync.yml", localExclude("Acme/template", "Check.kt")); f.commit(f.dest);
  mkdirSync(join(f.source, "lib/tasks"));
  f.git(f.source, "mv", "lib/Check.kt", "lib/tasks/Check.kt"); f.commit(f.source);
  f.sync();
  assert.equal(existsSync(join(f.dest, "lib/Check.kt")), false);
  assert.equal(existsSync(join(f.dest, "lib/tasks/Check.kt")), false);
});
