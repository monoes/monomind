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

## Not done
- Item 3 (narrow export for pre-search, enableCompileCache in hook-handler): not started.
- Item 5 (one `ps` listing in the mesh hooks): not started.
- Item 4 (lazy imports in agent exec): not started.
- Full `--force` build time with the new tie-break ordering: not measured.
- The getHashes deadlock did not show up again.
