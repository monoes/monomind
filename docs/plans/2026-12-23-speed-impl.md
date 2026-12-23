# Speed implementation report (branch w/perf, main merged at 2879568bf)

## Result

| Metric (before = main 2879568bf build, after = w/perf) | Before | After |
|---|---|---|
| build after a 1-file change, CPU ms (cli/src, 5 runs, median) | 6260 | 4218 (-33%) |
| same, wall ms | 5351 | 3920 (-27%) |
| same, files read | 4642 | 1974 |
| build with nothing changed, CPU ms | 419 | 413 (no change) |
| MCP monograph_query while vectors are being caught up, wall ms | 1023 | 39 |
| MCP monograph_brief, same condition | 871 | 93 |
| MCP monograph_impact, same condition | 410 | 61 |

MEASURED: `node scripts/bench-core.mjs --cli <build> --fixture <main>/packages/@monomind/cli/src --runs 5 --only 'monograph\.build|mcp\.calls'`, load average about 80.

Read the MCP rows with care: the bench calls right after `init`, while embedding is still catching up.
On a settled index the gain is small. On monograph/src, this branch before the last change gave query
about 50 ms and brief about 105 ms warm; the freshness check was about 30 ms of the query and now runs
alongside it. I did not re-measure the settled case after that change.
The research figure of about 600 ms for warm query/brief was most likely this catch-up (GUESS).

## Commits
- 2e69ab061 incremental sync leaves what a full build leaves
- e70fec940 `monograph build`, watch and the automatic rebuild use it (new `buildAsync` option `sync`)
- d1377dc1a embedding job in its own low-priority process; freshness check runs alongside the tool
- 7685f6bef monograph 4.0.11, helper hashes, plugin

## Equivalence (change 1)
Tests: `packages/@monomind/monograph/__tests__/integration/incremental-{full,resolution}-equivalence.test.ts`.
Compared: nodes, edges with confidence, postings of the 3 FTS tables, ordered search results, impact output.

IGNORED by the comparison:
- `nodes.community_id` and the communities table
- SQLite rowids
- `index_meta` (timestamps and stamps)
- digits after the 6th decimal (churnScore depends on commit age at build time)
- order of the lists inside an impact result (compared as sets)

Falls back to a full build: changed Python/Go/other non-TS/JS sources, config files, 25 or more changed
files, an index from before this change (once), or a failed sync.
So the speed-up applies to TS/JS and document edits only.

Behaviour changes:
- Ties are now broken by id (search order, and which processes are kept at the cap). On the eval
  sample one process changed (`size` for `unregisterHook`): 792 edges became 791.
- A sync does not repair bad rows that no changed file accounts for; `--force` does.

## Ranked output
`tests/eval/retrieval/run.mjs` on both builds: 56 of 56 graph rankings identical, and the same
MRR, recall, precision and tokens (MEASURED). The eval does not call monograph_brief.
`brief.ts` and `relevance.ts` were not touched.

## Checks
- `pnpm run test:all:run -- --maxWorkers=4` after the merge: 19409 passed, 4 failed. The 4 were stale
  plugin, helper hashes and version bump; fixed, and those 3 files then passed (34/34). The full suite
  was not run again after that fix.
- lint, typecheck, check-no-tmp-literals, check-skips, check-monograph-unused, check-doc-refs,
  generate-doc-counts --check, build-claude-plugin --check, check-package-bumps: pass.
  sync-claude-trees --check failed once on the new hashes; regenerated, then passed.
- Embedding child checked by hand with the real model: nice 10, vectors increase, gone after the
  server exits. Its extra memory (a second copy of the model) was not measured.

## Items 3 and 5 (added after the first report)

CPU ms, median of 9, `scripts/bench-core.mjs` (monograph/src fixture), before = main 2879568bf:

| Hook | CPU before | CPU after | wall before | wall after | other |
|---|---|---|---|---|---|
| PreToolUse.Grep (pre-search) | 181 | 84 | | | modules 267 -> 28 |
| UserPromptSubmit route | 235 | 135 | | | modules 287 -> 48 |
| SessionStart session-restore | 296 | 204 | | | modules 357 -> 118 |
| mesh-inbox | 50 | 55 | 109 | 83 | `ps` spawns 6 -> 1 |
| mesh-title (final) | 48 | unchanged | 78 | unchanged | reverted to main |

- Item 3: hooks load `storage/db.js` (also exported as `@monoes/monograph/db`), with a fallback to the
  full entry for older installs. It exports openDb/closeDb only: pre-search's staleness check is the
  helper's own `git rev-list` and never used monograph. Test: `tests/hooks/pre-search-modules.test.mjs`
  (cap 40).
- enableCompileCache NOT added: with NODE_COMPILE_CACHE, pre-search CPU was 53.0 -> 52.3 ms and pre-bash
  52.0 -> 50.6 ms (31 runs each, no gain).
- Item 5, mesh-inbox: one listing where there is no /proc. CPU is about level, wall is lower.
- Item 5, mesh-title: NOT shipped. On this machine (about 580 processes) a `ps -p` costs about 2 ms of
  CPU, a pid/ppid listing 16 ms, a listing with args 29 ms. One listing took mesh-title from 48 to 73 ms
  CPU and from 78 to 97 ms wall, so the change was reverted.
- Monograph is 4.0.12.

## Found while measuring

- `bench-core.mjs` was not measuring the build under test for hooks. The fixture resolved a published
  monograph from the npx cache, and SessionStart started `npx -y monomind@latest doctor --fix
  --component helpers` detached (`session-restore-handler.cjs:244`), which replaced the helpers. Fixed in
  the bench. Hook numbers in the earlier research report may be affected (GUESS).
- The same self-heal replaced helpers written by this newer, unreleased build with released ones.
  Worth a look: it runs whatever the npm registry calls latest. Not changed here.
- Mistake: one smoke run of `mesh-title.cjs` used the real HOME. It wrote
  `~/.monomind/mesh/sessions/59630.name` (this session's host) and may have swept files of dead sessions,
  as the hook does at every session start. Nothing was removed by me afterwards.

## Checks after items 3 and 5

- `pnpm run test:all:run -- --maxWorkers=4` with both items in: 19417 passed, 241 skipped.
- After the mesh-title revert: tests/mesh, tests/repo, tests/hooks 1958 passed, 1 skipped.
- lint, typecheck, the CI check scripts, sync-claude-trees, doc counts, plugin, package bumps and helper
  hashes: pass.

## Not done

- Item 4 (lazy imports in agent exec): skipped as instructed.
- Full `--force` build time with the new tie-break ordering: not measured.
- The getHashes deadlock did not show up again.
