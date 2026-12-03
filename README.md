# Reusable Actions for NeoTamia

This repository contains a collection of [reusable actions](https://docs.github.com/en/actions/using-workflows/reusing-workflows) for NeoTamia.

## Available Actions

- [JVM Build and Publish](./.github/workflows/jvm-build-and-publish.yml)

This action is used to automatically build and publish a java/kotlin project to a Maven repository.

### Usage

```yaml
build-and-publish:
  uses: NeoTamia/actions/.github/workflows/jvm-build-and-publish.yml@main
  with:
    publish: true # Optional
    release: false # Optional
    java-version: "21" # Optional
    java-distribution: "zulu" # Optional
    build-cache: "gradle" # Optional
    build-command: "./gradlew build" # Optional
    publish-command: "./gradlew publish" # Optional
    artifacts-to-upload-path: "build/repo/*.jar" # Optional
    retention-days: 4 # Optional
    runs-on: "['ubuntu-latest']" # Optional
  secrets: inherit
  #or
  secrets:
    MAVEN_USERNAME: ${{ secrets.MAVEN_USERNAME }}
    MAVEN_PASSWORD: ${{ secrets.MAVEN_PASSWORD }}
```

- [JVM Build](./.github/workflows/jvm-build.yml)

This action is used to automatically build a java/kotlin project.

### Usage

```yaml
build:
  uses: NeoTamia/actions/.github/workflows/jvm-build.yml@main
  with:
    java-version: "21" # Optional
    java-distribution: "zulu" # Optional
    build-cache: "gradle" # Optional
    build-command: "./gradlew build" # Optional
    default-branch: "main" # Optional
    artifacts-to-upload-path: "build/repo/*.jar" # Optional
    retention-days: 4 # Optional
    runs-on: "['ubuntu-latest']" # Optional
```

- [JVM Publish](./.github/workflows/jvm-publish.yml)

This action is used to automatically publish a java/kotlin project to a Maven repository.

### Usage

```yaml
publish:
  uses: NeoTamia/actions/.github/workflows/jvm-publish.yml@main
  with:
    release: false # Optional
    java-version: "21" # Optional
    java-distribution: "zulu" # Optional
    build-cache: "gradle" # Optional
    publish-command: "./gradlew publish" # Optional
    default-branch: "main" # Optional
    runs-on: "['ubuntu-latest']" # Optional
  secrets: inherit
  #or
  secrets:
    MAVEN_USERNAME: ${{ secrets.MAVEN_USERNAME }}
    MAVEN_PASSWORD: ${{ secrets.MAVEN_PASSWORD }}
```

- [JVM Test](./.github/workflows/jvm-test.yml)

This action is used to automatically run tests for a java/kotlin project.

### Usage

```yaml
test:
  uses: NeoTamia/actions/.github/workflows/jvm-test.yml@main
  permissions:
    checks: write
    pull-requests: write
  with:
    java-version: "21" # Optional
    java-distribution: "zulu" # Optional
    build-cache: "gradle" # Optional
    test-command: "./gradlew test" # Optional
    publish-test-report: "true" # Optional
    fail-on-test-failure: "true" # Optional
    retention-days: 4 # Optional
    runs-on: "['ubuntu-latest']" # Optional
```

- [Todo](./.github/workflows/todo.yml)

This action is used to automatically create a new issue when a commit containing the word `todo` or `fixme` is pushed to a branch.

### Usage

```yaml
todo:
  uses: NeoTamia/actions/.github/workflows/todo.yml@main
  permissions:
    issues: write
    contents: read
  with:
    runs-on: "['self-hosted']" # Optional
    MANUAL_COMMIT_REF: <commit_sha> # Only for manual runs
    MANUAL_BASE_REF: <commit_sha> # Only for manual runs
```

- [Release Please](./.github/workflows/release-please.yml)

This action is used to automatically create a new release PR when a commit is pushed to the dev branch.

### Usage

```yaml
release-please:
  uses: NeoTamia/actions/.github/workflows/release-please.yml@main
  permissions:
    contents: write
    pull-requests: write
  with:
    target-branch: "dev" # Optional
    default-branch: "main" # Optional
    config-file: ".release-please-config.json" # Optional
    manifest-file: ".release-please-manifest.json" # Optional
    runs-on: "['ubuntu-latest']" # Optional
    committer-email: "47529956+alwyn974@users.noreply.github.com" # Optional
    committer-name: "alwyn974" # Optional
    client-id: ${{ vars.RELEASE_PLEASE_CLIENT_ID }} # Optional
  secrets: inherit
  # or
  secrets:
    RELEASE_PLEASE_PRIVATE_KEY: ${{ secrets.RELEASE_PLEASE_PRIVATE_KEY }}
```

- [Gitflow Release](./.github/workflows/gitflow-release.yml)

This action is used to automatically create a gitflow release when a release PR is merged.

### Usage

```yaml
gitflow-release:
  uses: NeoTamia/actions/.github/workflows/gitflow-release.yml@main
  permissions:
    contents: write
  with:
    tag-name: "<tag_name>" # Required
    version: "<version>" # Required
    target-branch: "dev" # Optional
    default-branch: "main" # Optional
    runs-on: "['ubuntu-latest']" # Optional
    committer-email: "47529956+alwyn974@users.noreply.github.com" # Optional
    committer-name: "alwyn974" # Optional
    client-id: ${{ vars.RELEASE_PLEASE_CLIENT_ID }} # Optional
  secrets: inherit
  # or
  secrets:
    RELEASE_PLEASE_PRIVATE_KEY: ${{ secrets.RELEASE_PLEASE_PRIVATE_KEY }}
```

- [Template Sync](./.github/workflows/template-sync.yml)

Each generated repository **pulls** its parent GitHub template and opens a PR
**on itself** with `GITHUB_TOKEN`. The parent template never pushes to other
repos (and does not need permission to do so).

The parent is `template_repository` from the GitHub API, or `source:` in
`.github/template-sync.yml`. Root templates have no parent and the job no-ops.
Nested templates work the same way: `plugin-template` pulls `kotlin-template`;
a plugin created from `plugin-template` pulls `plugin-template`.

Triggers on the generated repo: daily schedule, `workflow_dispatch`, or
`repository_dispatch` (`template-sync`). The engine is stack-agnostic; each
template describes its files and identity tokens in `.github/template-sync.yml`.

Branch selection:

- Template source: workflow input `source_ref`, then destination config
  `source_ref`, then `prefer_branch` (default: `main`). If the preferred branch
  does not exist, use the template's default branch. An explicit `source_ref`
  must exist; it does not fall back silently.
- PR target: workflow input `base_branch`, otherwise `dev` if it exists,
  otherwise `main`.

For example, pin both branches in the caller's `jobs.sync.with`:

```yaml
source_ref: main
base_branch: dev
```

Existing destination configs with `prefer_branch: dev` still select `dev` unless
`source_ref` overrides it. Change that preference to `main` to adopt the new
source default. When switching to a branch behind the saved template SHA, the
engine waits without modifying files or the saved SHA until that branch catches
up. Divergent histories still fail: merge the previously integrated template
history into the selected source branch first.

The PR contains one squash commit with the cumulative template delta since the
last sync, restricted to configured paths and with the destination identity
substituted. All selected files use a real three-way merge; local customizations
are preserved and overlapping changes produce conflict markers in a draft PR.
Template deletions are propagated; renames are handled as a deletion and addition.
Conflicting binary changes stop the job for manual resolution.

The baseline is `.github/template-sync-state.json` after the first merged sync.
For the first run, the engine finds the template commit whose tree exactly matches
the generated repository's initial commit. The destination checkout therefore
needs its full history. If no exact match exists, set `source_sha:` in the
destination `.github/template-sync.yml` to the full SHA of the template version
originally used (or last integrated manually). The job fails rather than guessing
an ancestor. A saved baseline must belong to the configured template and share a direct
ancestry relationship with its current head.

Path selection (existing configuration keys remain supported):

- `overwrite`, `merge_toml`, `merge_json`, `three_way` — include matching paths.
  These now all apply only the upstream delta with a three-way merge, including
  JSON and TOML; they no longer overwrite complete files or all shared keys.
- `exclude` — never touch these paths (`src/**`, `README.md`, lockfiles, setup workflows).
- `local_exclude` — never take these paths **from the parent**, whatever the
  parent's own strategy selects. Empty by default.

`exclude` and `local_exclude` point in opposite directions. `exclude` is read from
the **source** config: it decides what a template sends to the repos it generates.
`local_exclude` is read from the **destination** config: it decides what a
generated repo accepts from its parent. Both live in the same
`.github/template-sync.yml`, so a nested template needs both without changing
`exclude`'s meaning: its `exclude` still filters its own children, its
`local_exclude` filters what it takes from its own parent.

A matched path is skipped entirely: no addition, no update, no deletion and no
merge, whatever the parent classified it as, so it never appears in the PR's
changed files; the PR body lists it under the skipped paths instead. The file stays exactly as it is in the destination. The saved SHA still advances, so a
locally excluded path does not come back in a later sync.

`local_exclude` is pinned to one parent: `local_exclude_parent` must name it,
otherwise the list is ignored and the job logs why.

```yaml
local_exclude_parent: NeoTamia/kotlin-template
local_exclude:
  - buildSrc/build.gradle.kts
```

GitHub copies `.github/template-sync.yml` into every repo generated from a
template, so the copy keeps the list but not the parent. A plugin generated from
plugin-template pulls plugin-template, which never matches
`local_exclude_parent: NeoTamia/kotlin-template`, so the copied list is inert
there. Set the field in each repo that needs it.

Patterns use the same glob syntax as `exclude` and are matched against the
**destination** path, that is after the identity substitution (`mapPath`), because
that is the path the child repo author sees. `template.txt` in the parent is
`app.txt` in a repo named `app`, and a pattern for one does not match the other. A
pattern without a folder is matched against the file name at any depth, so
`Check.kt` covers `buildSrc/src/main/kotlin/Check.kt`.

Illustration of the syntax, for plugin-template pulling kotlin-template (not a
ready configuration, see the caveats below):

```yaml
# .github/template-sync.yml of plugin-template
local_exclude_parent: NeoTamia/kotlin-template
local_exclude:
  - buildSrc/build.gradle.kts                             # keep Shadow, drop the checker
  - '*-kotlin-provided.gradle.kts'                        # plugintemplate-kotlin-provided.gradle.kts
  - CheckNoKotlinRuntimeTask.kt
  - KotlinRuntimeLeaks.kt
```

The first entry matters because `buildSrc/build.gradle.kts` is in kotlin-template's
`three_way` list: without it, each sync rewrites the dependency block from the
parent. The others are file-name patterns, so they still match after a directory move that keeps the name.

Three limits worth knowing:

- Excluding a file does not exclude what references it. In kotlin-template the root
  `build.gradle.kts` registers `checkNoKotlinRuntime` against
  `CheckNoKotlinRuntimeTask`, `*-publish.gradle.kts` depends on that task and
  `*-kotlin-provided.gradle.kts` uses `KotlinRuntimeLeaks`; all of them are in the
  parent's `three_way` list and keep syncing. Exclude those too, or the child build
  fails on code it no longer has. The block above only shows the syntax; working
  this out for plugin-template is a separate change in that repo.
- Renames are handled as a deletion plus an addition, and each path is checked on
  its own: an excluded old path is not deleted, an excluded new path is not added.
  A rename away from an excluded path adds the new file next to the old one, which
  stays. A rename onto an excluded path deletes the old file and adds nothing. When
  both paths match, as a file-name pattern does across a directory move, the old
  file stays where it is and the new one never arrives.
- Dropping an exclusion later re-imports nothing by itself. The file was never
  added, so it comes back at the parent's next change to it, and with no local copy
  to merge against it arrives as a whole-file conflict in a draft PR.

The PR also updates the saved SHA, even when the delta only affects excluded or
locally excluded paths. A dry run applies files locally without advancing this
saved SHA.

Built-in identity tokens, derived from the GitHub owner/repo name:

| Token | Example (`NeoTamia/kotlin-template`) |
|---|---|
| `{owner}` | `NeoTamia` |
| `{owner_lower}` | `neotamia` |
| `{owner_slug}` | `neotamia` |
| `{kebab}` | `kotlin-template` |
| `{pascal}` | `KotlinTemplate` |
| `{camel}` | `kotlinTemplate` |
| `{display}` | `Kotlin Template` |
| `{slug}` | `kotlintemplate` |
| `{slug_no_prefix}` | `kotlintemplate` (or `config` for `NTConfig`) |

Set `identity.prefix` to the organization prefix that should be stripped from
repository names for the `{slug_no_prefix}` token. The prefix is removed
case-insensitively only when followed by an uppercase letter or a separator, so
`NTConfig` → `config`, `NTDiscordBot` → `discordbot`, `NT_Config` → `config`,
but `NTools` is left unchanged. The prefix defaults to empty, making
`{slug_no_prefix}` equal `{slug}`.

Stack-specific strings go under `identity.extra`. The key is the literal in the
template; the value is interpolated for the destination repo:

```yaml
# Gradle / Kotlin
identity:
  prefix: NT
  extra:
    re.neotamia.kotlintemplate: re.{owner_slug}.{slug_no_prefix}
    neotamia-build: "{slug}-build"

# Node / monorepo
identity:
  extra:
    "@neotamia/monorepo-template": "@{owner_lower}/{kebab}"
    NeoTamia/monorepo-template: "{owner}/{kebab}"
    ghcr.io/neotamia: "ghcr.io/{owner_lower}"
```

The workflow runs in the generated repository. Grant `contents: write` and
`pull-requests: write` so `GITHUB_TOKEN` can open the PR there. No GitHub App
and no `secrets: inherit` are required for public templates.

### Usage

```yaml
name: Template Sync

on:
  schedule:
    - cron: "17 6 * * *"
  workflow_dispatch:
    inputs:
      dry_run:
        description: "Log the files that would change, without opening a PR"
        type: boolean
        default: false
      draft_pr:
        description: "Open the sync PR as a draft"
        type: boolean
        default: false
  repository_dispatch:
    types: [template-sync]

concurrency:
  group: template-sync
  cancel-in-progress: false

jobs:
  sync:
    name: Pull parent template
    uses: NeoTamia/actions/.github/workflows/template-sync.yml@main
    permissions:
      contents: write
      pull-requests: write
    with:
      dry_run: ${{ github.event_name == 'workflow_dispatch' && inputs.dry_run || false }}
      draft_pr: ${{ github.event_name == 'workflow_dispatch' && inputs.draft_pr || false }}
```

- [JVM Lint](./.github/workflows/jvm-lint.yml)

This action is used to automatically run lint checks for a java/kotlin project.

### Usage

```yaml
lint:
  uses: NeoTamia/actions/.github/workflows/jvm-lint.yml@main
  permissions:
    contents: read
    checks: write
    issues: write
    pull-requests: write
  with:
    java-version: "21" # Optional
    java-distribution: "zulu" # Optional
    build-cache: "gradle" # Optional
    lint-command: "./gradlew spotlessCheck" # Optional
    runs-on: "['ubuntu-latest']" # Optional
```
