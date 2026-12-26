# Publishing to npm

> Restored from the pre-regeneration CLAUDE.md (git HEAD). CLAUDE.md is now generator output, so this operational runbook lives here instead — edit it directly, do not paste it back into CLAUDE.md.

**These 10 packages are real.** Each has exactly one source directory in this repo and is
the only correct thing to publish. Anything on the npm account that is not in this table
is not a live package — see "Deprecated aliases" below.

| npm name | Source directory | Role |
| --- | --- | --- |
| `monomind` | repo root | **Umbrella shim only** — no code of its own; pins and re-execs the CLI |
| `@monoes/monomindcli` | `packages/@monomind/cli/` | The real CLI engine (all commands, MCP server, `.claude` tree) |
| `@monoes/monograph` | `packages/@monomind/monograph/` | Knowledge graph |
| `@monoes/memory` | `packages/@monomind/memory/` | Memory backend library |
| `@monoes/hooks` | `packages/@monomind/hooks/` | Hook registry + <!-- doc-count:workers -->9<!-- /doc-count:workers --> on-demand workers |
| `@monoes/mcp` | `packages/@monomind/mcp/` | MCP server framework |
| `@monoes/routing` | `packages/@monomind/routing/` | Semantic routing |
| `@monoes/monobrowse` | `packages/@monoes/monobrowse/` | CDP browser automation |
| `@monoes/monodesign` | `packages/@monoes/monodesign/` | Design intelligence |
| `monofence-ai` | `packages/monofence-ai/` | AI-manipulation defense |

### Deprecated aliases — never publish these again

- **`@monoes/monomind`** (last: 1.18.11) — stub that pinned `monomind` at an exact old version.
- **`@monoes/monofence-ai`** (last: 1.0.0) — stub that pinned `monofence-ai@1.0.0`.

Both were hand-published one-offs with no source directory here, both went stale, and both
are now `npm deprecate`d pointing at their unscoped counterparts. They are intentionally
left published (unpublishing would break anyone who pinned them). If you find yourself
about to publish a "scoped alias", don't — there is no such pattern in this repo.

### `monomind` is a shim, not a second copy of the CLI

Until 2.7.12, root `package.json` shipped the entire CLI payload (`dist/`, `bin/`,
`.claude/`) *in addition to* `@monoes/monomindcli` shipping the same thing — ~27 MB of
duplicate bytes per release, and two packages that had to be version-bumped in lockstep or
silently diverge. Root now ships only `bin/cli.js` + README + LICENSE (~11 kB) and declares
`"@monoes/monomindcli": "<exact version>"` as its single dependency.

Do not re-add `packages/@monomind/cli/**` to the root `files` array.

`bin/cli.js` resolves the CLI by scanning `require.resolve.paths()` on the filesystem
rather than calling `require.resolve()` on the package — the CLI's `exports` map gates
every specifier, and older published versions export `"."` with only an `import` condition,
which makes CJS `require.resolve()` throw `ERR_PACKAGE_PATH_NOT_EXPORTED`. The filesystem
scan keeps a new umbrella working against an older installed CLI.

## Publishing to npm

`monomind` is a shim that pins `@monoes/monomindcli` exactly. Two numbers must
agree, and the pin itself is generated — never hand-written:

- root `package.json` → `version`
- `packages/@monomind/cli/package.json` → `version`
- root `package.json` → `dependencies["@monoes/monomindcli"]` is **`workspace:*`**,
  which pnpm rewrites to the CLI's exact version when it builds the tarball

`npm run check:versions` (wired into root `prepublishOnly`) blocks the publish on
drift, on a hand-written pin, and on publishing root with the wrong tool.

**Publish only through the tag-triggered release workflow (#797).** Pushing a `v*` tag
runs `.github/workflows/release.yml`, the only place npm provenance (`dist.attestations`) is
produced. A version published by hand, by a person or by the release org, has no provenance,
and the workflow then skips it as already on npm (2.29.3 and 2.29.4 went out this way).
The commands below are what the workflow runs; use them for a local dry run
(`--dry-run`), not to release.

**Inside that workflow, publish both the CLI and root with `pnpm publish`, never `npm publish`.** npm
does not understand the workspace protocol — it copies package.json verbatim, so
a published tarball would depend on the literal string `workspace:*`, which no
consumer can resolve. Nothing looks wrong at publish time; the package simply
installs for nobody. Root has always used `workspace:*` to pin the CLI. Since
issue #130, the CLI package *itself* also uses `workspace:*` for eight sibling
deps (`@monoes/monobrowse`, `@monoes/monodesign`, `@monoes/monograph`, `@monoes/hooks`,
`@monoes/mcp`, `@monoes/memory`, `@monoes/routing`, `monofence-ai`) — both packages are affected, not just root. Each has its own
`prepublishOnly` guard (`scripts/check-publish-versions.mjs` for root,
`packages/@monomind/cli/scripts/check-workspace-deps.mjs` for the CLI) that
blocks a non-pnpm publish (override with `MONOMIND_ALLOW_NPM_PUBLISH=1` only if
you are certain).

**Publish the CLI before the umbrella,** and do not push the version bump until the
CLI is on npm: the pin resolves against the registry for anyone outside this
workspace, so a bump pushed early breaks CI with `ERR_PNPM_NO_MATCHING_VERSION`.

Fresh clone or fresh worktree: the CLI's `tsc` build needs its workspace deps'
`dist/` output to already exist, which a bare `pnpm install` does not build.
Build them first with the same filter the root `build` script uses.

```bash
# 0. Fresh checkout only: build the CLI's workspace deps before its own build
pnpm --filter "@monoes/monomindcli^..." run build

# 1. Bump the version in BOTH package.json files. Leave the pin alone.
#    Direct edit — `npm version` chokes on workspace:* protocol entries.
npm run check:versions          # verify before going further

# 2. Build + publish the CLI (the real payload) — pnpm, not npm (the workflow does this)
cd packages/@monomind/cli && npm run build
pnpm publish --tag latest --no-git-checks

# 3. Publish the umbrella shim from repo root — pnpm, not npm (the workflow does this)
cd ../../.. && pnpm publish --tag latest --no-git-checks

# Verify — these two must report the SAME version (registry propagation can lag
# a few minutes behind a successful publish; re-check rather than re-publish)
npm view @monoes/monomindcli dist-tags --json
npm view monomind dist-tags --json
```

Publish the CLI **before** the umbrella: the umbrella pins the CLI exactly, so publishing
it first leaves a window where `npm i monomind` cannot resolve its own dependency.

Sub-packages (`@monoes/memory`, `@monoes/monograph`, …) version and publish independently
from their own directories — they are not part of the umbrella's lockstep. Only `monomind`
and `@monoes/monomindcli` take the release number. The 2.24.0 release published eight
sub-packages (`@monoes/monobrowse`, `@monoes/monodesign`, `@monoes/hooks`, `@monoes/mcp`,
`@monoes/memory`, `@monoes/monograph`, `@monoes/routing`, `monofence-ai`) at 2.24.0 instead of
on their own lines; that cannot be unpublished, so their lines continue from 2.24.0. To stop
it happening again, `scripts/check-package-bumps.mjs` (part of `npm run check:versions`) fails
when a sub-package's major version rose since the last release tag without a breaking commit
(`type(scope)!:` or a `BREAKING CHANGE:` footer) touching it. It skips when no release tag is
reachable, and `MONOMIND_ALLOW_MAJOR_BUMP=1` is the escape hatch. A package with a first-use
pin (`monofence-ai`, which the CLI installs on first use) moves its pin, lock entry and file
hashes in the same commit as its version (see below).

### A first-use pin released with the CLI

The CLI pins `monofence-ai` by version, tarball integrity and file hashes, so a new
`monofence-ai` and the CLI that pins it go out in one release, with the integrity computed
before anything is published:

1. Bump `packages/monofence-ai/package.json` (and the CLI and umbrella as usual), then
   `pnpm run build`, on **Node 22** like the release workflow: the bytes `pnpm pack` produces
   depend on the zlib of the Node that runs pnpm (Node 26 gives another integrity).
2. In `packages/@monomind/cli/src/utils/optional-deps.ts` set the new version. In
   `optional-deps-locks.ts` set the lock entry (root dependency, `version`, `resolved` URL,
   `license`, `engines`) and the code pins (`version`, `sha256sum` of every `dist/**/*.js`).
3. `pnpm run build`, then `node scripts/check-first-use-pins.mjs`. It fails and prints the
   `pnpm pack` integrity; put that in the lock entry, build again and re-run until it passes.
   Do this last: a later change to `monofence-ai`'s shipped files, README or manifest changes it.
4. Commit, and run the Release workflow from the Actions tab with `publish` false. Its
   `Check first-use pins` step is the verdict on the runner (it precedes the Publish step,
   whatever that then does in a dry run). Tag only after it passes.

The workflow then publishes `monofence-ai` before the CLI, and the CLI's `prepublishOnly` runs
the same check against the `dist.integrity` npm serves. If the step before publishing fails,
nothing was published: fix the pin and tag again. If the CLI's check fails, `monofence-ai` is
on npm and the CLI is not: confirm the served tarball's file hashes equal the pins, pin its
integrity, and release again (the published version is skipped).

Root `prepublishOnly` also runs `node scripts/generate-doc-counts.mjs --check` and
`node scripts/check-doc-refs.mjs`, so a doc that states a stale tool, agent, skill or worker
count, or cites a source symbol that no longer exists, blocks the publish. Regenerate counts
with `pnpm run docs:counts`.

## Version policy

Packages are versioned **independently**. Do not switch to lockstep.

| Package | Version line |
| --- | --- |
| `monomind` (root) and `@monoes/monomindcli` | The release number. Always equal; bump both together. |
| every other package (`hooks`, `routing`, `mcp`, `memory`, `monograph`, `monobrowse`, `monodesign`, `monofence-ai`) | Its own semver line. Bump only when its shipped files change. |

Bump rules:

- **Umbrella and CLI move together.** Edit both `package.json` versions; leave the umbrella's `workspace:*` pin alone.
- **A sub-package whose shipped files changed since its version was set must be bumped** (patch or minor, by the change), and published before the CLI. "Shipped" excludes tests, vitest config and markdown, and a manifest that differs in no consumer-visible key. The version is set by the commit, merge commits included, that declares it while no parent does; its shipped files are compared with those at `HEAD`, and if branches set the same number apart, with each of them.
- **A sub-package takes a major only with a breaking commit** (`type(scope)!:` or a `BREAKING CHANGE:` footer) touching it since the last release tag. Never copy the release number onto a sub-package (#636).
- **A bump does not cascade.** Dependents use `workspace:*`, which pnpm rewrites to the exact version at pack time, so a bumped sub-package is picked up by the next CLI publish without editing the CLI.

`pnpm run check:versions` runs all of these through `scripts/check-versions.mjs` (one summary, every check runs even after a failure; `--no-registry` skips the three that need npm). Each script also runs alone:

| Script | Enforces |
| --- | --- |
| `check-publish-versions.mjs` | umbrella and CLI versions equal; the doc site's logo version (`logo-ver` in `doc/index.html`) matches them; umbrella pin is `workspace:*`; publishing root with pnpm |
| `check-package-bumps.mjs` | shipped changes need a bump; no unearned major. `MONOMIND_ALLOW_STALE_PACKAGES=1` / `MONOMIND_ALLOW_MAJOR_BUMP=1` skip |
| `check-workspace-protocol.mjs` | every sibling dependency uses `workspace:` |
| `check-overrides-source.mjs` | overrides live only in `pnpm-workspace.yaml` |
| `check-repository-field.mjs` | every published package has a non-empty `repository.url`, which npm provenance requires (a missing one fails the publish with E422) |
| `check-published-pins.mjs` | the packages a manifest pins already exist on npm (needs the registry; checks one package, `.` by default). An absent version is retried for about 8.5 minutes, or about 26 for the `name@version` entries in `MONOMIND_JUST_PUBLISHED`, which the release workflow sets to what its run published. `MONOMIND_ALLOW_UNPUBLISHED_PINS=1` skips |
| `check-release-attestations.mjs` | every package in the release set that is on npm carries `dist.attestations` (needs the registry; packages not on npm yet are skipped; the workflow runs it after the Publish step; `MONOMIND_ALLOW_NO_ATTESTATIONS=1` skips). The `MONOMIND_JUST_PUBLISHED` entries, which the Publish step also hands to this step, are not skipped: each is waited for (about 26 minutes) and then checked, and one npm still does not serve fails the check; re-run the failed job once npm serves it. A missing attestation means the version was published outside the workflow |
| `check-release-deps.mjs` | every workspace dependency of a package in the release set (`release-packages.mjs`) is on npm or released in the same run (needs the registry; skipped with no previous published `v*` tag). `MONOMIND_ALLOW_UNPUBLISHED_PINS=1` skips. `--preflight` instead checks the release host: the CLI's pinned Claude SDK is installed in `~/.monomind/deps` (`$MONOMIND_HOME/deps`) and `generate-claude-trees.mjs --probe` runs |

| `check-first-use-pins.mjs` | not part of `check:versions`: the integrity the CLI pins for a workspace package it installs on first use equals npm's `dist.integrity`, or, for a version not on npm yet, the sha512 of `pnpm pack` (needs the build and the registry; no skip variable). The workflow runs it before the Publish step, and the CLI's `prepublishOnly` runs it again, waiting for the `MONOMIND_JUST_PUBLISHED` entries and comparing those with npm only |

Root `prepublishOnly` still calls the first five scripts directly; `check-release-deps.mjs` runs as its own step of the release workflow and `check-release-attestations.mjs` runs as the step after Publish, and its `--preflight` form in the release org's PREFLIGHT.

### Tagging and the release workflow

Tag every release `v<umbrella version>`. `node scripts/tag-release.mjs` refuses on a dirty tree or failing checks, then **prints** the `git tag -a` and `git push origin` commands; it never runs them. Pushing the tag starts `.github/workflows/release.yml`: it builds, runs `check-versions --no-registry`, then `check-release-deps` and `check-first-use-pins` (registry-backed, so not part of that run), then `test:all:run`, then publishes with pnpm, with `NPM_CONFIG_PROVENANCE` set, every package whose version differs from the previous published `v*` tag (`scripts/release-packages.mjs`: a tag whose `monomind` version is not on npm is skipped, and an unreachable registry fails the run; `--base <ref>` overrides), in dependency order (every package after the workspace packages in its `dependencies`, `optionalDependencies` and `peerDependencies`, so siblings first, then the CLI, then the umbrella; a dependency cycle fails the run), skipping versions already on npm, then verifies each published package has `dist.attestations`. A re-run may republish a version npm accepted but does not serve yet: npm's "previously published" or "previously staged" refusal of exactly that version counts as already published, and every other publish error fails the run. Run it from the Actions tab with `publish` left false for a dry run.

The workflow authenticates with npm [trusted publishing](https://docs.npmjs.com/trusted-publishers) (OIDC), so there is no npm token. One-time setup the maintainer owns, per published package:

```bash
npm trust github <package> --repo monoes/monomind --file release.yml --env release --allow-publish
```

It needs npm 11.15+, 2FA, and a package that already exists on npm. `--allow-publish` is required: without it npm only allows staged publishing. A setup that no publish has used expires after 48 hours, so set up a package shortly before the release that first publishes it. The workflow also needs the `release` GitHub environment and `id-token: write`. Releases published before this workflow existed (2.29.4 and earlier) carry no provenance attestations. The first tag has no previous tag to diff against, so run `release-packages.mjs --base <ref>` by hand once to check the list.

## The release org

A release is run by the `release` org, defined in `.monomind/orgs/release.json` and mirrored in
`config/orgs/release.json`. It has ten roles: `release-captain` (boss), `builder`, `cli-qa`,
`integration-qa`, `runtime-qa`, `maintainer`, `fixer`, `docs-writer`, `publisher` and
`release-auditor`. It runs with a 4,000,000-token budget, task-scoped sessions and
`completion_evidence` on, so a task closes only on commands and exit codes pinned to a commit.

It is a sections org. Every role except the captain sits in one of eight sections (`build`,
`qa-cli`, `qa-integration`, `qa-runtime`, `repair`, `docs`, `ship`, `audit`) and the sections
hand work over as schema-validated documents rather than free-text reports: `build-record` and
`test-record` (builder), `qa-cli-record`, `qa-integration-record` and `qa-runtime-record` (the QA
roles), `fix-record` (maintainer and fixer), `docs-record` (docs-writer), `prep-record` (publisher)
and `audit-verdict` (release-auditor). Each is a compact record of SHAs, check rows and log
paths with cited command evidence. `publisher` accepts or rejects the build, test, QA, fix, docs
and audit records, `docs-writer` accepts `fix-record`, `release-auditor` accepts `prep-record`, and
the captain reads every document. A rejection goes straight to the producer and each section
caps rework at two rounds. The captain still dispatches every task and keeps the pipeline,
triage and fix-cap rules.

Startup context is kept small: every role pins one ~5 KB shared rules skill
(`monomind-release-rules`) plus its own skills (`release-scratch`, `release-commit`,
`release-captain-ops`), and the long procedures load on demand: `release-preflight-setup`,
`release-integrate-prep` and `release-publish` for `publisher`, `release-closeout` for the
captain.

One run is meant to be unattended. PREFLIGHT comes first, run by `publisher` (the one role with
credentials) as a read-only task: it cannot check npm trusted publishing (`npm trust list` needs a one-time password), so it checks GitHub and git
push rights, a Claude login for the agent trials, tools and disk, and the captain asks the human
once, only when something is missing. After that the org verifies, fixes, updates
docs and the site, bumps the version and CHANGELOG, and re-verifies the release commit. On an
evidence-backed GO it fast-forwards `main` and pushes the tag, which starts the release workflow: npm
publishing runs there, from CI with provenance, never from the operator's machine (#797). Once every
package is live it creates the GitHub release,
confirms the website deploy, syncs local `main`, files GitHub issues for anything left unfixed
and cleans up. Only the `publisher` role has `policy.git: push`; the captain and the auditor are
read-only.

The operator signs the org before it runs (`monomind org sign release`) and signs it again after
anything changes its instructions, including the release rules skill it loads. Start it with
`monomind org run release`; [Org Runtime](concepts/org-runtime.md) covers how org runs work.

## Several sessions, one repo

Several Claude sessions can work in the same clone and release from it.

**CHANGELOG.md merge driver.** A release turns `## [Unreleased]` into `## [X.Y.Z] — <date>`
on origin. A session that added entries under `## [Unreleased]` in the meantime used to hit
a CHANGELOG.md conflict on every `git merge origin/main`. `.gitattributes` routes
CHANGELOG.md to the `monomind-changelog` merge driver, `scripts/merge-changelog.mjs`. It keeps
the released sections verbatim and puts every entry that only your side added into one
`## [Unreleased]` above them, deduped and grouped under their `### Added` / `### Fixed` / …
headings. Any other kind of conflict is left to you as an ordinary one. Git only knows the
driver once it is registered in the clone's config, once per clone (every worktree shares it):

```bash
pnpm run setup:merge-drivers
```

Without it, `.gitattributes` has no effect and git merges CHANGELOG.md as plain text. To use
it for one merge without registering it:

```bash
git -c merge.monomind-changelog.driver="node scripts/merge-changelog.mjs %O %A %B" merge origin/main
```

If a merge already stopped on the conflict, register the driver, run
`git checkout -m CHANGELOG.md` to redo that file's merge with it, check the file has no
conflict markers left, and `git add CHANGELOG.md`.

**Release lock.** Only one release org run per clone at a time. Before PREFLIGHT,
release-captain runs `node scripts/release-lock.mjs acquire --runtime
.monomind/orgs/release/runtime.json`. That is an atomic `mkdir` under
`~/.monomind/release-locks/`, keyed by the clone's git common dir, so the main checkout
and every worktree share one lock. A second run finds the lock held, reports "release
already in progress by run X (pid, host, since)" and ends without doing anything. The
captain releases the lock at the end of every run, GO or NO-GO. The lock is not kept in
`.git` itself because the captain runs with `policy.git: read`, where `.git` is read-only.
A lock whose holder is gone is taken over at once by the next acquire: its run ended in
`runtime.json`, its pid is dead or now names another process (checked only from the pid
namespace that recorded it; another user's process counts as that), the machine rebooted, or it is older than 12 hours. A run
whose `bus.jsonl` was quiet for 30 minutes, or is gone, is not enough, since a sleeping computer leaves
every log quiet: the acquire then watches it for 25 seconds awake and takes over only if no
new event or beat arrives (the holder's daemon beats on the lock every 10 seconds).
`status` reports such a lock as held. A daemon that finds its lock taken, or removed by `release --force`, stops its run.
A lock freed or ended while an acquire watches it is taken.
To check or clear it by hand:

```bash
node scripts/release-lock.mjs status
node scripts/release-lock.mjs release --force   # only when no release is running, or its holder is wedged
```

## Keeping the `.claude` trees in sync

The same asset tree exists five times in this repo, and `@monoes/monomindcli` ships one of
those copies (`packages/@monomind/cli/.claude`) to every npm user:

| Tree | Role |
| --- | --- |
| `.claude/` | What maintainers edit and run against. |
| `packages/@monomind/cli/.claude/` | Shipped to npm, **and the asset source `init` copies from**. A deliberate **superset** — extra agents, skills, `commands/`. |
| `.agents/skills/` | Shared install target for opencode/kimi/codex. |
| `.gemini/skills/`, `.kimi-code/skills/` | Passive mirrors. |

`monomind init --force` is safe to run inside this repo. It only writes the trees a platform
adapter points at — `.claude/` and `.agents/skills` — and writes each shipped file exactly as it
ships: ownership is tracked by content hash in `.monomind/init-manifest.json`, not by markers in
the file (older versions wrapped the Mastermind skills in `skills:<owner>:<name>` marker blocks;
see GH #344). A file already identical to the shipped copy is not rewritten; a file you
hand-edited is left as-is and the incoming shipped version is written alongside it as
`<file>.monomind-new` so you can diff and merge at your own pace. The migration away from
the old markers runs on the next plain `init` or `init --force` (not `init upgrade`, which
only touches helpers, the statusline and `CLAUDE.md`/`CAPABILITIES.md`).

After hand-editing `.claude/`, regenerate the derived trees (they are gitignored, so nothing needs committing):

```bash
pnpm run sync:claude-trees          # generate
pnpm run sync:claude-trees:check    # regenerate into a temp dir twice, compare; exit 1 on a problem
```

`packages/@monomind/cli/.claude/` (the shipped tree) is the root `.claude/` plus the files in
`packages/@monomind/cli/claude-overlay/`, minus repo-only paths. The CLI `build`, `prepack` and
the vitest global setup run the generator, so a pack or publish always ships a fresh tree.
The generator copies only git-tracked `.claude/` files. Where `git ls-files` cannot list them
(no checkout, a sandbox that blocks git) it warns and copies every file on disk instead, which
can include untracked machine-local files; with `--strict` it fails instead. `prepack` passes
`--strict` and `--check` implies it, so a pack or publish never ships an untracked file.
`node scripts/generate-claude-trees.mjs --probe` checks, without writing anything, that a host
can run the generator.
`tests/repo/no-skill-ownership-markers.test.ts` fails if a skill file carries a `skills:`
ownership marker.

The check mode runs in `pnpm run verify` and in CI. Full rationale is at the top of
`scripts/generate-claude-trees.mjs`.
