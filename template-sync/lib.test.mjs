import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  classifyFile,
  defaultConfig,
  identityFromRepo,
  interpolate,
  isLocallyExcluded,
  loadConfig,
  localExcludePatterns,
  mapPath,
  mergeJson,
  mergeToml,
  pathMatches,
  replacementPairs,
  substitute,
  threeWayMerge,
} from "./lib.mjs";

function gradleConfig() {
  const config = defaultConfig();
  config.overwrite.push(
    ".github/workflows/build.yml",
    "gradle/wrapper/**",
    "settings.gradle.kts",
  );
  config.merge_toml = ["gradle/libs.versions.toml"];
  config.three_way.push("buildSrc/src/main/kotlin/*-build.gradle.kts", "gradle.properties");
  config.exclude.push(".github/workflows/project-setup.yml", "modules/**");
  config.identity.prefix = "NT";
  config.identity.extra = {
    "re.neotamia.kotlintemplate": "re.{owner_slug}.{slug_no_prefix}",
    "neotamia-build": "{slug}-build",
  };
  config.identity.owner_files = [
    "README.md",
    "CONTRIBUTING.md",
    "settings.gradle.kts",
    "buildSrc/src/main/kotlin/*-build.gradle.kts",
  ];
  return config;
}

/** Parse a config body without a repository around it. */
function parseConfig(text) {
  const dir = mkdtempSync(join(tmpdir(), "template-sync-config-"));
  try {
    mkdirSync(join(dir, ".github"));
    writeFileSync(join(dir, ".github/template-sync.yml"), text);
    return loadConfig(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("tree glob matches wrapper files", () => {
  assert.equal(pathMatches("gradle/wrapper/gradle-wrapper.properties", "gradle/wrapper/**"), true);
  assert.equal(pathMatches("gradle/wrapper/gradle-wrapper.jar", "gradle/wrapper/**"), true);
  assert.equal(pathMatches("gradle/libs.versions.toml", "gradle/wrapper/**"), false);
});

test("filename glob matches convention plugin", () => {
  assert.equal(
    pathMatches(
      "buildSrc/src/main/kotlin/neotamia-build.gradle.kts",
      "buildSrc/src/main/kotlin/*-build.gradle.kts",
    ),
    true,
  );
});

test("the config parser reads lists and nested identity maps", () => {
  const config = parseConfig(`
prefer_branch: dev
exclude:
  - archived-demo
overwrite:
  - .editorconfig
  - gradle/wrapper/**
identity:
  prefix: NT
  extra:
    re.neotamia.kotlintemplate: re.{owner_slug}.{slug_no_prefix}
    neotamia-build: "{slug}-build"
  owner_files:
    - README.md
    - settings.gradle.kts
`.trim());
  assert.equal(config.prefer_branch, "dev");
  assert.deepEqual(config.exclude, ["archived-demo"]);
  assert.deepEqual(config.overwrite, [".editorconfig", "gradle/wrapper/**"]);
  assert.equal(config.identity.prefix, "NT");
  assert.equal(config.identity.extra["re.neotamia.kotlintemplate"], "re.{owner_slug}.{slug_no_prefix}");
  assert.equal(config.identity.extra["neotamia-build"], "{slug}-build");
  assert.deepEqual(config.identity.owner_files, ["README.md", "settings.gradle.kts"]);
});

test("a block list at its key's own indentation keeps the keys after it", () => {
  const config = parseConfig("three_way:\n- a.txt\n- b.txt\nprefer_branch: dev\noverwrite:\n- c.txt\n");
  assert.deepEqual(config.three_way, ["a.txt", "b.txt"]);
  assert.equal(config.prefer_branch, "dev");
  assert.deepEqual(config.overwrite, ["c.txt"]);
});

test("bad indentation fails loudly instead of dropping the rest of the file", () => {
  assert.throws(() => parseConfig("three_way:\n\t- a.txt\n"), /template-sync\.yml/);
  assert.throws(() => parseConfig("three_way: [unclosed\n"), /template-sync\.yml/);
});

test("an unknown top-level key is an error naming it and the valid ones", () => {
  assert.throws(() => parseConfig("three-way:\n  - a.txt\n"), /unknown key "three-way"/);
  assert.throws(() => parseConfig("three-way:\n  - a.txt\n"), /three_way/);
});

test("values keep a hash and scalar settings are always strings", () => {
  const config = parseConfig("exclude:\n  - foo#bar\nsource_ref: 2\nsource: true\n");
  assert.deepEqual(config.exclude, ["foo#bar"]);
  assert.equal(config.source_ref, "2");
  assert.equal(config.source, "true");
});

test("a duplicate key is an error", () => {
  assert.throws(() => parseConfig("prefer_branch: dev\nprefer_branch: main\n"), /prefer_branch/);
});

test("an unknown key under identity is an error naming it and the valid ones", () => {
  assert.throws(() => parseConfig("identity:\n  extras:\n    a: b\n"), /identity: unknown key "extras"/);
  assert.throws(() => parseConfig("identity:\n  extras:\n    a: b\n"), /extra.*owner_files/);
  assert.throws(() => parseConfig("identity:\n  owner_file:\n    - README.md\n"), /unknown key "owner_file"/);
});

test("scalar settings keep their exact text", () => {
  const config = parseConfig("source_sha: 1234567e10\nsource_ref: 2\nprefer_branch: true\n");
  assert.equal(config.source_sha, "1234567e10");
  assert.equal(config.source_ref, "2");
  assert.equal(config.prefer_branch, "true");
});

test("lists and maps are still validated with every scalar read as text", () => {
  assert.deepEqual(parseConfig("three_way:\n  - 2024\n  - true\n").three_way, ["2024", "true"]);
  assert.deepEqual(parseConfig("three_way: [a, b]\n").three_way, ["a", "b"]);
  assert.throws(() => parseConfig("three_way:\n  a: b\n"), /three_way.*glob patterns/);
  assert.throws(() => parseConfig("identity:\n  extra:\n    - a\n"), /identity\.extra.*mapping/);
});

test("a flow sequence is a real list", () => {
  assert.deepEqual(parseConfig("local_exclude: [a.txt, b.txt]\n").local_exclude, ["a.txt", "b.txt"]);
  assert.deepEqual(parseConfig("three_way: [AGENTS.md]\n").three_way, ["AGENTS.md"]);
});

test("identityFromRepo is stack-agnostic", () => {
  const kotlin = identityFromRepo("NeoTamia", "kotlin-template");
  assert.equal(kotlin.package, undefined);
  assert.equal(kotlin.kebab, "kotlin-template");
  assert.equal(kotlin.pascal, "KotlinTemplate");
  assert.equal(kotlin.camel, "kotlinTemplate");
  assert.equal(kotlin.display, "Kotlin Template");
  assert.equal(kotlin.slug, "kotlintemplate");
  assert.equal(kotlin.slug_no_prefix, "kotlintemplate");
  assert.equal(kotlin.owner_lower, "neotamia");
  assert.equal(kotlin.owner_slug, "neotamia");
  assert.equal(interpolate("re.{owner_slug}.{slug}", kotlin), "re.neotamia.kotlintemplate");
  assert.equal(interpolate("@{owner_lower}/{kebab}", kotlin), "@neotamia/kotlin-template");

  const node = identityFromRepo("Acme", "my-app");
  assert.equal(interpolate("@{owner_lower}/{kebab}-config", node), "@acme/my-app-config");
  assert.equal(interpolate("{slug}-build", identityFromRepo("NeoTamia", "plugin-template")), "plugintemplate-build");
});

test("organization prefix is stripped for slug_no_prefix only", () => {
  const config = gradleConfig();
  const source = identityFromRepo("NeoTamia", "kotlin-template", "NT");
  const dest = identityFromRepo("NeoTamia", "NTConfig", "NT");
  assert.equal(dest.slug, "ntconfig");
  assert.equal(dest.slug_no_prefix, "config");

  const rewritten = substitute(
    'val baseGroup = "re.neotamia.kotlintemplate"\nid("neotamia-build")\n',
    source,
    dest,
    "buildSrc/src/main/kotlin/neotamia-build.gradle.kts",
    config,
  );
  assert.match(rewritten, /re\.neotamia\.config/);
  assert.match(rewritten, /ntconfig-build/);
  assert.doesNotMatch(rewritten, /re\.neotamia\.ntconfig/);
  assert.equal(
    mapPath("buildSrc/src/main/kotlin/neotamia-build.gradle.kts", source, dest, config),
    "buildSrc/src/main/kotlin/ntconfig-build.gradle.kts",
  );

  assert.equal(identityFromRepo("NeoTamia", "NTDiscordBot", "NT").slug_no_prefix, "discordbot");
  assert.equal(identityFromRepo("NeoTamia", "NT_Config", "NT").slug_no_prefix, "config");
  assert.equal(identityFromRepo("NeoTamia", "Config", "NT").slug_no_prefix, "config");
  assert.equal(identityFromRepo("NeoTamia", "NTools", "NT").slug_no_prefix, "ntools");
  assert.equal(identityFromRepo("NeoTamia", "NTConfig").slug_no_prefix, "ntconfig");
});

test("gradle extras rewrite package, convention plugin, and path", () => {
  const source = identityFromRepo("NeoTamia", "kotlin-template");
  const dest = identityFromRepo("NeoTamia", "plugin-template");
  const config = gradleConfig();
  const rewritten = substitute(
    'val baseGroup = "re.neotamia.kotlintemplate"\nid("neotamia-build")\n',
    source,
    dest,
    "buildSrc/src/main/kotlin/neotamia-build.gradle.kts",
    config,
  );
  assert.match(rewritten, /re\.neotamia\.plugintemplate/);
  assert.match(rewritten, /plugintemplate-build/);
  assert.equal(
    mapPath("buildSrc/src/main/kotlin/neotamia-build.gradle.kts", source, dest, config),
    "buildSrc/src/main/kotlin/plugintemplate-build.gradle.kts",
  );
});

test("npm extras rewrite scoped packages without touching dest-only names", () => {
  const source = identityFromRepo("NeoTamia", "monorepo-template");
  const dest = identityFromRepo("Acme", "shop");
  const config = defaultConfig();
  config.identity.extra = {
    "@neotamia/monorepo-template": "@{owner_lower}/{kebab}",
    "NeoTamia/monorepo-template": "{owner}/{kebab}",
    "ghcr.io/neotamia": "ghcr.io/{owner_lower}",
  };
  const rewritten = substitute(
    '{"name":"@neotamia/monorepo-template-config","registry":"ghcr.io/neotamia"}',
    source,
    dest,
    "packages/config/package.json",
    config,
  );
  assert.equal(rewritten, '{"name":"@acme/shop-config","registry":"ghcr.io/acme"}');
  const pairs = replacementPairs(source, dest, config.identity.extra);
  assert.equal(pairs[0][0].length >= pairs[1][0].length, true);
});

test("mergeToml updates shared keys and keeps dest extras", () => {
  const template = `# catalog
[versions]
kotlin = "2.4.10"
shadow = "9.6.1"

[libraries]
kotlinGradlePlugin = { module = "org.jetbrains.kotlin:kotlin-gradle-plugin", version.ref = "kotlin" }

[plugins]
kotlin = { id = "org.jetbrains.kotlin.jvm", version.ref = "kotlin" }
`;
  const dest = `# catalog
[versions]
kotlin = "2.3.21"
shadow = "9.4.2"
paperweight = "2.0.0-beta.21"

[libraries]
kotlinGradlePlugin = { module = "org.jetbrains.kotlin:kotlin-gradle-plugin", version.ref = "kotlin" }
papermcApi = { module = "io.papermc.paper:paper-api", version.ref = "papermc" }

[plugins]
kotlin = { id = "org.jetbrains.kotlin.jvm", version.ref = "kotlin" }
paperweight = { id = "io.papermc.paperweight.userdev", version.ref = "paperweight" }
`;
  const merged = mergeToml(template, dest);
  assert.match(merged, /kotlin = "2\.4\.10"/);
  assert.match(merged, /shadow = "9\.6\.1"/);
  assert.match(merged, /paperweight = /);
  assert.match(merged, /papermcApi/);
  assert.match(merged, /paperweight = \{ id/);
});

test("mergeJson updates shared deps and keeps dest-only keys", () => {
  const template = `{
  "name": "@acme/shop",
  "devDependencies": {
    "typescript": "6.0.3",
    "turbo": "2.10.9"
  }
}
`;
  const dest = `{
  "name": "@acme/shop",
  "devDependencies": {
    "typescript": "5.9.0",
    "eslint": "9.0.0"
  },
  "scripts": {
    "dev": "custom"
  }
}
`;
  const merged = JSON.parse(mergeJson(template, dest));
  assert.equal(merged.devDependencies.typescript, "6.0.3");
  assert.equal(merged.devDependencies.turbo, "2.10.9");
  assert.equal(merged.devDependencies.eslint, "9.0.0");
  assert.equal(merged.scripts.dev, "custom");
});

test("three-way merge preserves dest custom lines", () => {
  const ancestor = "aaa\nbbb\nccc\nddd\neee\n";
  const dest = "aaa\nbbb\nccc\nddd\ncustom\n";
  const incoming = "changed\nbbb\nccc\nddd\neee\n";
  const { text, conflict } = threeWayMerge(ancestor, dest, incoming);
  assert.equal(conflict, false);
  assert.match(text, /changed/);
  assert.match(text, /custom/);
});

test("defaults are stack-agnostic; gradle files need template config", () => {
  const defaults = defaultConfig();
  assert.equal(classifyFile("gradle/libs.versions.toml", defaults), null);
  assert.equal(classifyFile("package.json", defaults), null);
  assert.equal(classifyFile("AGENTS.md", defaults), "three_way");
  assert.equal(classifyFile(".github/workflows/build.yml", defaults), null);
  assert.equal(classifyFile(".editorconfig", defaults), "overwrite");
  assert.equal(classifyFile(".github/workflows/template-sync.yml", defaults), null);
  assert.equal(classifyFile(".github/template-sync.yml", defaults), null);
  assert.equal(classifyFile(".github/workflows/build.yml", defaults), null);

  const gradle = gradleConfig();
  assert.equal(classifyFile("gradle/libs.versions.toml", gradle), "merge_toml");
  assert.equal(classifyFile("buildSrc/src/main/kotlin/neotamia-build.gradle.kts", gradle), "three_way");
  assert.equal(classifyFile("modules/core/src/main/kotlin/App.kt", gradle), null);
  assert.equal(classifyFile(".github/workflows/project-setup.yml", gradle), null);
  assert.equal(classifyFile(".github/workflows/build.yml", gradle), null);
});

test("the sync state is never synced, whatever the template lists", () => {
  const config = defaultConfig();
  config.exclude = [];
  config.three_way = [".github/**"];
  config.overwrite = [".github/template-sync-state.json"];
  assert.equal(classifyFile(".github/template-sync-state.json", config), null);
  assert.equal(classifyFile(".github/template-sync.yml", config), null);
});

test("loadConfig reads nested identity and empty source as a string", () => {
  const dir = mkdtempSync(join(tmpdir(), "template-sync-config-"));
  try {
    mkdirSync(join(dir, ".github"));
    writeFileSync(
      join(dir, ".github/template-sync.yml"),
      `source:
source_ref:
prefer_branch: dev
merge_json:
  - package.json
identity:
  prefix: NT
  extra:
    "@neotamia/monorepo-template": "@{owner_lower}/{kebab}"
  owner_files:
    - README.md
overwrite:
  - .editorconfig
`,
    );
    const config = loadConfig(dir);
    assert.equal(config.source, "");
    assert.equal(config.source_ref, "");
    assert.equal(config.prefer_branch, "dev");
    assert.deepEqual(config.overwrite, [".editorconfig"]);
    assert.deepEqual(config.merge_json, ["package.json"]);
    assert.equal(config.identity.prefix, "NT");
    assert.equal(config.identity.extra["@neotamia/monorepo-template"], "@{owner_lower}/{kebab}");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("local_exclude is read like other keys and empty by default", () => {
  assert.deepEqual(defaultConfig().local_exclude, []);
  assert.equal(defaultConfig().local_exclude_parent, "");
  const dir = mkdtempSync(join(tmpdir(), "template-sync-local-exclude-"));
  try {
    mkdirSync(join(dir, ".github"));
    writeFileSync(
      join(dir, ".github/template-sync.yml"),
      `local_exclude_parent: NeoTamia/kotlin-template
local_exclude:
  - buildSrc/build.gradle.kts
  - '**/*-kotlin-provided.gradle.kts'
three_way:
  - AGENTS.md
`,
    );
    const config = loadConfig(dir);
    assert.equal(config.local_exclude_parent, "NeoTamia/kotlin-template");
    assert.deepEqual(config.local_exclude, [
      "buildSrc/build.gradle.kts",
      "**/*-kotlin-provided.gradle.kts",
    ]);
    assert.deepEqual(config.three_way, ["AGENTS.md"]);
    assert.deepEqual(config.exclude, defaultConfig().exclude);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("local exclusion matches the mapped destination path", () => {
  const config = gradleConfig();
  config.identity.extra["neotamia-kotlin-provided"] = "{slug}-kotlin-provided";
  const source = identityFromRepo("NeoTamia", "kotlin-template", "NT");
  const dest = identityFromRepo("NeoTamia", "plugin-template", "NT");
  const sourcePath = "buildSrc/src/main/kotlin/neotamia-kotlin-provided.gradle.kts";
  const destPath = mapPath(sourcePath, source, dest, config);
  assert.equal(destPath, "buildSrc/src/main/kotlin/plugintemplate-kotlin-provided.gradle.kts");

  assert.equal(isLocallyExcluded(destPath, [destPath]), true);
  assert.equal(isLocallyExcluded(destPath, ["**/*-kotlin-provided.gradle.kts"]), true);
  // A pattern without a folder matches the file name anywhere, which survives a rename.
  assert.equal(isLocallyExcluded(destPath, ["*-kotlin-provided.gradle.kts"]), true);
  assert.equal(isLocallyExcluded("lib/tasks/Check.kt", ["Check.kt"]), true);

  // The template path is not what the child repo author sees.
  assert.equal(isLocallyExcluded(destPath, [sourcePath]), false);
  assert.equal(isLocallyExcluded(destPath, ["buildSrc/build.gradle.kts"]), false);
  assert.equal(isLocallyExcluded("buildSrc/build.gradle.kts", ["buildSrc/build.gradle.kts"]), true);
});

test("local_exclude applies only to the parent it names", () => {
  const config = defaultConfig();
  config.local_exclude = ["lib/build.kts"];
  assert.deepEqual(localExcludePatterns(config, "NeoTamia/kotlin-template"), []);

  config.local_exclude_parent = "NeoTamia/kotlin-template";
  assert.deepEqual(localExcludePatterns(config, "NeoTamia/kotlin-template"), ["lib/build.kts"]);
  assert.deepEqual(localExcludePatterns(config, "neotamia/KOTLIN-template"), ["lib/build.kts"]);
  // A repo generated from this one inherits the config by copy, but not this parent.
  assert.deepEqual(localExcludePatterns(config, "NeoTamia/plugin-template"), []);
  assert.deepEqual(localExcludePatterns(config, ""), []);

  const empty = defaultConfig();
  empty.local_exclude_parent = "NeoTamia/kotlin-template";
  assert.deepEqual(localExcludePatterns(empty, "NeoTamia/kotlin-template"), []);
});

test("local_exclude accepts a single pattern and rejects what the parser cannot read", () => {
  assert.deepEqual(parseConfig("local_exclude:\n").local_exclude, []);
  assert.deepEqual(parseConfig("local_exclude: []\n").local_exclude, []);
  assert.deepEqual(parseConfig("local_exclude: a.txt\n").local_exclude, ["a.txt"]);
  assert.deepEqual(parseConfig("local_exclude:\n  - 2024\n").local_exclude, ["2024"]);
  assert.deepEqual(
    parseConfig("local_exclude:\n  - a.txt\n  - 'Check.kt'\n").local_exclude,
    ["a.txt", "Check.kt"],
  );

  assert.deepEqual(parseConfig("local_exclude: [a.txt, b.txt]\n").local_exclude, ["a.txt", "b.txt"]);
  assert.throws(() => parseConfig("local_exclude:\n  a: b\n"), /local_exclude.*glob patterns/);
});

test("local_exclude_parent must be a single repository", () => {
  assert.equal(parseConfig("local_exclude_parent:\n").local_exclude_parent, "");
  assert.equal(
    parseConfig("local_exclude_parent: NeoTamia/kotlin-template\n").local_exclude_parent,
    "NeoTamia/kotlin-template",
  );
  // A scalar setting is read as text, so a bare number never reaches the comparison.
  assert.equal(parseConfig("local_exclude_parent: 2\n").local_exclude_parent, "2");
  assert.throws(
    () => parseConfig("local_exclude_parent:\n  - a\n  - b\n"),
    /local_exclude_parent.*"owner\/repo"/,
  );
});
