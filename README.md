# Reusable Actions for NeoTamia

This repository contains a collection of [reusable actions](https://docs.github.com/en/actions/using-workflows/reusing-workflows) for NeoTamia.

## Versioning

Releases follow [semantic versioning](https://semver.org) and are tagged `vX.Y.Z`. A breaking change (an input
removed or renamed, a changed default or behaviour) bumps the major version; new inputs or workflows bump the minor
one; fixes bump the patch one. [release-please](https://github.com/googleapis/release-please) opens the release PR
from the conventional commits on `main`, and merging it creates the tag, the GitHub release and the changelog.

The major tag (`v1`, `v2`…) is moved to every new release of that major line. Pick one of:

```yaml
# pinned (recommended): Renovate/Dependabot open a PR for each new release, majors included
uses: NeoTamia/actions/.github/workflows/jvm-build.yml@<commit sha> # v1.2.3
# follow the major line: fixes and features arrive without a PR, breaking changes never do
uses: NeoTamia/actions/.github/workflows/jvm-build.yml@v1
```

Avoid `@main`: it receives breaking changes as soon as they are merged.

## Available Actions

- [JVM Build and Publish](./.github/workflows/jvm-build-and-publish.yml)

This action is used to automatically build and publish a java/kotlin project to a Maven repository, optionally to [Maven Central](#maven-central) as well.

### Usage

```yaml
build-and-publish:
  uses: NeoTamia/actions/.github/workflows/jvm-build-and-publish.yml@v1
  with:
    publish: true # Optional
    release: false # Optional
    java-version: "21" # Optional
    java-distribution: "zulu" # Optional
    build-cache: "gradle" # Optional
    build-command: "./gradlew build" # Optional
    publish-command: "./gradlew publish" # Optional
    maven-central: ${{ vars.MAVEN_CENTRAL == 'true' }} # Optional
    maven-central-command: "./gradlew publishAndReleaseToMavenCentral -PmavenCentral=true" # Optional
    artifacts-to-upload-path: "build/repo/*.jar" # Optional
    retention-days: 4 # Optional
    runs-on: "['ubuntu-latest']" # Optional
  secrets: inherit
  #or
  secrets:
    MAVEN_USERNAME: ${{ secrets.MAVEN_USERNAME }}
    MAVEN_PASSWORD: ${{ secrets.MAVEN_PASSWORD }}
    MAVEN_CENTRAL_USERNAME: ${{ secrets.MAVEN_CENTRAL_USERNAME }} # Optional
    MAVEN_CENTRAL_PASSWORD: ${{ secrets.MAVEN_CENTRAL_PASSWORD }} # Optional
    SIGNING_KEY: ${{ secrets.SIGNING_KEY }} # Optional
    SIGNING_PASSWORD: ${{ secrets.SIGNING_PASSWORD }} # Optional
```

#### Maven Central

Set `maven-central: true` to also publish to the [Central Portal](https://central.sonatype.com).
Nothing changes when it is false: only `repo.neotamia.re` is published, exactly as before.

The step only runs for a tag: `publish`, `release` and `maven-central` are all true **and**
`github.ref` starts with `refs/tags/`, which a `pull_request` event never has. A Central release is
immutable, so a manual `release: true` run on a branch never reaches it. Snapshots stay on
`repo.neotamia.re`.

It runs **before** the `repo.neotamia.re` publish, so a failed Central step stops the job before
anything reaches `repo.neotamia.re`. Whether a rejection by Central (a missing signature, wrong
coordinates, a snapshot version) fails that step depends on the Gradle plugin:

- `com.vanniktech.maven.publish` 0.37.0 and later wait for Central to validate the deployment by
  default (`SONATYPE_DEPLOYMENT_VALIDATION=VALIDATED`). A rejection fails the step while nothing has
  been deployed anywhere, and a new run retries both steps.
- Older versions, such as 0.34.0, or `SONATYPE_DEPLOYMENT_VALIDATION=NONE` return once the bundle is
  uploaded. Only an upload error fails the step: a rejection shows up only on
  [central.sonatype.com](https://central.sonatype.com/publishing/deployments), after the job has
  published to `repo.neotamia.re`, so check the deployment there after each release.

If Central succeeded and the `repo.neotamia.re` step failed, running the job again fails at
Central — the same version cannot be uploaded there twice — and never reaches the second step.
Re-running the failed run is not reliable either: it can reuse the original variable values. Instead,
start a new `workflow_dispatch` run of the caller's workflow on the tag with Central turned off (set
the caller's `MAVEN_CENTRAL` repository variable to `false` first and back afterwards, since callers
usually pass `maven-central: ${{ vars.MAVEN_CENTRAL == 'true' }}`, or have the caller pass
`maven-central: false`), or publish that version to `repo.neotamia.re` by hand.

The workflow only drives Gradle; the project holds the other half of the contract the default
command relies on:

- the Central target is registered only when `-PmavenCentral=true` is passed explicitly, never
  because credentials exist, which is why the default `maven-central-command` carries the flag;
- a `-SNAPSHOT` version is refused, so a snapshot cannot be uploaded;
- signing is enabled only when `signingInMemoryKey` is non-blank, so the four secrets below are what
  make an upload acceptable.

Override `maven-central-command` to run another task, and keep `-PmavenCentral=true` on it.

The step requires all four optional secrets; if one of `MAVEN_CENTRAL_USERNAME`,
`MAVEN_CENTRAL_PASSWORD`, `SIGNING_KEY` or `SIGNING_PASSWORD` is empty it fails with an error
listing the missing ones instead of attempting an unsigned or unauthenticated upload. Secrets are
only ever passed as environment variables, never interpolated into the script.

What each secret is:

- `MAVEN_CENTRAL_USERNAME` / `MAVEN_CENTRAL_PASSWORD` — the Central Portal **user token**
  (central.sonatype.com → Account → Generate User Token), not the account password.
- `SIGNING_KEY` — the ASCII-armored private GPG key, exported with
  `gpg --armor --export-secret-keys <key-id>`.
- `SIGNING_PASSWORD` — the passphrase of that key.

They are exposed to Gradle as `ORG_GRADLE_PROJECT_mavenCentralUsername`,
`ORG_GRADLE_PROJECT_mavenCentralPassword`, `ORG_GRADLE_PROJECT_signingInMemoryKey` and
`ORG_GRADLE_PROJECT_signingInMemoryKeyPassword`, which is where the
`com.vanniktech.maven.publish` plugin reads them from. On the `repo.neotamia.re` publish step both
workflows expose the signing key and its passphrase the same way, and that step is the one that runs
on every publish: every artifact published there is signed when `SIGNING_KEY` is set, snapshots
included, not only releases.
A wrong `SIGNING_PASSWORD` while `SIGNING_KEY` is set therefore breaks every publish, snapshots
included, not only Central releases.

Callers opt in with a repository or organization Actions variable and inherit the org secrets:

```yaml
build-and-publish:
  uses: NeoTamia/actions/.github/workflows/jvm-build-and-publish.yml@v1
  with:
    publish: true
    release: ${{ startsWith(github.ref, 'refs/tags/') }}
    maven-central: ${{ vars.MAVEN_CENTRAL == 'true' }}
  secrets: inherit
```

`secrets: inherit` is what makes the four secrets reach the workflow; naming them explicitly in the
`secrets:` block works too. The Gradle side needs the `com.vanniktech.maven.publish` plugin
configured for the Central Portal and the `publishAndReleaseToMavenCentral` task available, which is
what `maven-central-command` runs by default.

- [JVM Build](./.github/workflows/jvm-build.yml)

This action is used to automatically build a java/kotlin project.

### Usage

```yaml
build:
  uses: NeoTamia/actions/.github/workflows/jvm-build.yml@v1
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
  uses: NeoTamia/actions/.github/workflows/jvm-publish.yml@v1
  with:
    release: false # Optional
    java-version: "21" # Optional
    java-distribution: "zulu" # Optional
    build-cache: "gradle" # Optional
    publish-command: "./gradlew publish" # Optional
    default-branch: "main" # Optional
    maven-central: ${{ vars.MAVEN_CENTRAL == 'true' }} # Optional
    maven-central-command: "./gradlew publishAndReleaseToMavenCentral -PmavenCentral=true" # Optional
    runs-on: "['ubuntu-latest']" # Optional
  secrets: inherit
  #or
  secrets:
    MAVEN_USERNAME: ${{ secrets.MAVEN_USERNAME }}
    MAVEN_PASSWORD: ${{ secrets.MAVEN_PASSWORD }}
    MAVEN_CENTRAL_USERNAME: ${{ secrets.MAVEN_CENTRAL_USERNAME }} # Optional
    MAVEN_CENTRAL_PASSWORD: ${{ secrets.MAVEN_CENTRAL_PASSWORD }} # Optional
    SIGNING_KEY: ${{ secrets.SIGNING_KEY }} # Optional
    SIGNING_PASSWORD: ${{ secrets.SIGNING_PASSWORD }} # Optional
```

Maven Central works exactly as in [JVM Build and Publish](#maven-central): the same `maven-central`
and `maven-central-command` inputs, the same four optional secrets, the signing key on its
`repo.neotamia.re` step, and the same tag-only Central step running before it. With
`maven-central: false` the job publishes to `repo.neotamia.re` exactly as before. This workflow has
no `publish` input, so `release: true` on a tag is all the Central condition needs.

- [JVM Test](./.github/workflows/jvm-test.yml)

This action is used to automatically run tests for a java/kotlin project.

### Usage

```yaml
test:
  uses: NeoTamia/actions/.github/workflows/jvm-test.yml@v1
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
  uses: NeoTamia/actions/.github/workflows/todo.yml@v1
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
  uses: NeoTamia/actions/.github/workflows/release-please.yml@v1
  permissions:
    contents: write
    pull-requests: write
  with:
    target-branch: "dev" # Optional
    default-branch: "main" # Optional
    config-file: "release-please-config.json" # Optional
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
  uses: NeoTamia/actions/.github/workflows/gitflow-release.yml@v1
  permissions:
    contents: write
  with:
    tag-name: "<tag_name>" # Required
    version: "<version>" # Required
    tag-names: "<tag_names>" # Optional, every tag released together (default: tag-name)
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

A manifest release can cut several components in one release pull request (for example
`api-v1.2.0` and `web-v0.4.0`). Their tags point to the same commit, so promote them once:
`release-please.yml` exposes every tag of the run as `tag_names`, and `gitflow-release.yml` names
one release branch after all of them (`release/api-v1.2.0+web-v0.4.0`). Calling it once per
component would race on pushes to the default branch.

```yaml
gitflow-release:
  needs: release-please
  if: ${{ needs.release-please.outputs.releases_created == 'true' }}
  uses: NeoTamia/actions/.github/workflows/gitflow-release.yml@main
  permissions:
    contents: write
  secrets: inherit
  with:
    tag-name: ${{ fromJSON(needs.release-please.outputs.outputs)[format('{0}--tag_name', fromJSON(needs.release-please.outputs.paths_released)[0])] }}
    version: ${{ fromJSON(needs.release-please.outputs.outputs)[format('{0}--version', fromJSON(needs.release-please.outputs.paths_released)[0])] }}
    tag-names: ${{ needs.release-please.outputs.tag_names }}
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
substituted. Local customizations are preserved, and overlapping changes produce
conflict markers in a draft pull request. Template deletions are propagated;
renames are handled as a deletion and addition.

A file that cannot be merged as text is never a reason to stop the run:
a binary file the destination changed is left as it is and reported in the PR
body, and a symlink in the template is reported instead of being written as a
regular file. An added file takes the template's executable bit, so a script
stays executable. On an existing file the bit only moves when the template
changed it: a bit set in this repository stays, and a mode-only change upstream
changes the mode without touching this repository's content. A conflict a human has to look at always opens or
updates the pull request, even when it is the only thing in the delta.

The baseline is `.github/template-sync-state.json` after the first merged sync.
For the first run, the engine finds the template commit whose tree exactly matches
the generated repository's initial commit. The destination checkout therefore
needs its full history. If no exact match exists, set `source_sha:` in the
destination `.github/template-sync.yml` to the full SHA of the template version
originally used (or last integrated manually). The job fails rather than guessing
an ancestor. A saved baseline must name the configured template and share a direct
ancestry relationship with its current head; otherwise the message says whether a
state file or `source_sha` is the one to fix.

GitHub copies `.github/template-sync-state.json` into every repo generated from a
template, so a fresh generated repo starts with the state of its grandparent (a
plugin carries `NeoTamia/kotlin-template`). That state is ignored with a log line
and the engine falls back to the tree match above, so the first sync of a
generated repo works. The save is then rewritten with the real parent. The
template's own state file is never synced either.

Path selection (existing configuration keys remain supported):

- `overwrite` — the destination takes the parent's file as it is, local
  divergences included. **Empty by default**: the shared org files
  (`.editorconfig`, `.github/renovate.json5`, issue and PR templates,
  `CODE_OF_CONDUCT.md`, `CONTRIBUTING.md`) are in `three_way` by default so a repo
  keeps its own edits. Ask for `overwrite` when losing them is what you want.
- `merge_toml` — per key, inside each `[table]`: the destination keeps its order,
  comments and formatting, a key changed on one side takes that side, and a key
  changed differently on both sides gets conflict markers around that line only.
  A key the parent adds is appended to its table; a key it deletes is removed
  unless the destination changed it. Tables and keys are matched by name, not by
  spelling: `[ versions ]` and `[versions]`, or `"kotlin"` and `kotlin`, are the
  same. Multi-line values (arrays, inline tables) are read as one value; a file
  using multi-line string literals falls back to the line merge.
- A key or a whole table **the destination deleted while the parent changed it**
  is a conflict: the deleted side is empty and the parent's version is shown
  between the markers, so it is never re-added behind your back. Delete versus
  unchanged stays deleted. So two adjacent keys bumped on each side no longer
  conflict, and a key added on both sides is never emitted twice. A quoted key
  with a dot (`"a.b"`) stays a different key from the path `a.b`.
- Repeated headers (`[[bin]]`) are only told apart by their place in the file. A
  file with them merges by key only while all three versions list the same tables
  in the same order; once a side adds, removes or moves a table, the whole file
  falls back to the line merge and is listed in the PR body for review.
- A file the destination deleted while the parent changed it is a conflict for
  `merge_toml` and `merge_json` as well: it goes through the line merge, never
  silently restored.
- `merge_json` — recursively over objects; arrays and scalars are atomic values.
  The output keeps the destination indent and trailing newline, and a `__proto__`
  key is data like any other. A key changed differently on both sides cannot be
  written without breaking the file, so that file falls back to the line merge
  and is listed in the PR body as merged line by line (it may carry no markers).
- `three_way` — a line-based three-way merge.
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

The saved SHA lives in the pull request, so it only advances when one is opened. A
pull request is skipped only when **nothing in the delta could ever be applied**:
every path is unselected by the config or refused by `local_exclude`. In that case
the next run recomputes the same delta and skips it again, which is harmless.

As soon as a selected path changed upstream, the pull request is opened even when
there is nothing to write — say both sides' Renovate already bumped `kotlin` to
2.4. The PR then only advances the saved SHA, and that matters: without it the next
delta would start from 2.3 and turn the parent's 2.5 into a false conflict. A dry
run applies files locally without advancing the SHA at all.

`.github/template-sync.yml` is parsed as YAML, and a mistake is an error rather
than a silently ignored setting:

- an unknown top-level key fails the run, naming the key and listing the valid
  ones (`source`, `source_ref`, `source_sha`, `prefer_branch`, `overwrite`,
  `merge_toml`, `merge_json`, `three_way`, `exclude`, `local_exclude`,
  `local_exclude_parent`, `identity`) — a typo like `three-way:` no longer drops a
  whole strategy. The same check applies to `identity`
  (`prefix`, `extra`, `owner_files`), so `extras:` is caught too;
- a duplicated key fails the run, and so does a YAML syntax error (a tab in the
  indentation, an unclosed sequence), with the file and line;
- list fields take a block list, a flow sequence (`three_way: [AGENTS.md]`), a
  single pattern, or nothing; anything else is a config error;
- every scalar is read as written, never as a number or a bool: `source_ref: 2`
  reaches git as `"2"` and `source_sha: 1234567e10` keeps its exact text instead
  of becoming `12345670000000000`.

An open sync pull request is respected:

- if `chore/template-sync` carries a commit a human authored (a conflict
  resolution someone pushed), the run logs a warning, writes the reason to the job
  summary and exits without touching anything: it would force-push over them.
  Resolve or close that PR first. A dry run is never blocked. Only the commit
  author counts: `create-pull-request` commits as
  `github-actions[bot] <41898282+github-actions[bot]@users.noreply.github.com>`,
  and a `Co-authored-by` trailer does not make a commit human. If the open pull
  requests or their commits cannot be read at all, or a pull request holds 100
  commits or more (one page), the sync is blocked rather than risking them. A sync pull request opened by an older version of this workflow
  was committed as whoever triggered the run, so it blocks every run: close it
  once the caller moves to this version;
- the workflow only ever *drafts* the pull request, while the sync has conflicts,
  on every run and not only when it is created. It never marks it ready: a human
  who read the conflicts marks it ready themselves. An explicit `draft_pr: true`
  wins as well;
- two runs of the same repository never overlap: the workflow uses a concurrency
  group per repository.

The engine has one runtime dependency, [`yaml`](https://eemeli.org/yaml/), pinned
in `template-sync/package.json` with a lockfile. Both `template-sync.yml` and
`template-sync-test.yml` install it with `npm ci` on Node 24, so a version bump
comes from Renovate like any other dependency. Run the tests with
`node --test template-sync/*.test.mjs` after `npm ci --prefix template-sync`.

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
    uses: NeoTamia/actions/.github/workflows/template-sync.yml@v1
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
  uses: NeoTamia/actions/.github/workflows/jvm-lint.yml@v1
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
