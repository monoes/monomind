# Monograph Command Reference (`monomind monograph`)

> Command reference for `monomind monograph` CLI subcommands and native `monograph_*` MCP tools.
> Engine: `@monoes/monograph`; the CLI version is whatever `monomind --version` prints.

---

## Overview

The `monomind monograph` command family manages Monomind's knowledge graph (`@monoes/monograph`). It parses code with Tree-sitter WASM grammars (no native builds), indexes documents (md/mdx/txt/rst) and PDFs next to it, and stores everything in SQLite WAL-mode tables. It tracks graph freshness via Git commits, calculates change blast radius, and builds a wiki-style document graph.

Defined in `packages/@monomind/cli/src/commands/monograph.ts` and `packages/@monomind/cli/src/mcp-tools/monograph-tools.ts`.

---

## CLI Subcommands (8)

Every subcommand takes `-p, --path <dir>` for the root to work on (default: the current directory).

| Subcommand | Description | Key Flags | Source Reference |
|---|---|---|---|
| `build` | Builds or rebuilds the graph from code, docs and PDFs | `-f, --force` (full rebuild even if the index is fresh), `--code-only` (index code only and remove documents from the index; remembered per project, `--no-code-only` indexes documents again; without either flag the stored scope is kept), `--llm` and `--llm-sections <n>` (Claude semantic extraction, default 50 sections), `--tool-assets` (also index `.pi/` and the agent/skill definitions under `.claude/`; off by default, remembered per project, `--no-tool-assets` turns it off), `--compiler` (opt-in TypeScript compiler pass to confirm and add TS/JS `CALLS`/`REFERENCES` edges without deleting heuristic edges; requires `typescript`, remembered per project, `--no-compiler` turns it off; measured peak process-tree memory on this repo is 2.48 GB vs 1.05 GB off including the 1.47 GB native TypeScript child, wall time 43 s vs 24 s), `--report-path <path>` (where `GRAPH_REPORT.md` goes; default `.monomind/GRAPH_REPORT.md`, env `MONOGRAPH_REPORT_PATH`) | [`monograph-build.ts → buildCommand`](packages/@monomind/cli/src/commands/monograph-build.ts#buildCommand) |
| `embed` | Embeds symbol and document summaries so search can answer plain-language questions. Incremental (only new or changed summaries) and resumable; a cold run over a large repository takes minutes, so it normally runs in the background after a build instead | `-p, --path`, `--max-seconds <n>` (stop after N seconds; run again to continue). Needs the local model (`monomind download-embeddings`); `MONOGRAPH_EMBED=0` turns the semantic index off | [`monograph-embed.ts → embedCommand`](packages/@monomind/cli/src/commands/monograph-embed.ts#embedCommand) |
| `import-scip` | Opt-in: reads a SCIP index (`scip-typescript`, `scip-python`, ...) and adds compiler-resolved references to the graph. A pair the build already linked is confirmed with an `evidence` entry of kind `scip` (its row is not replaced); any other pair gets a `REFERENCES` edge with the reason `scip: reference` at confidence 0.95. See the package README, "Importing a SCIP index" | `<index.scip>` (argument), `-p, --path`, `--path-prefix <dir>`, `--keep-confidence`, `--dry-run` | [`monograph-import-scip.ts`](packages/@monomind/cli/src/commands/monograph-import-scip.ts) |
| `wiki` | Scans all docs and PDFs in the project into a searchable document graph (exits with an error on a code-only index) | `-f, --force`, `--llm`, `--llm-sections <n>` (default 100) | [`monograph-wiki.ts`](packages/@monomind/cli/src/commands/monograph-wiki.ts) |
| `search` | Searches the graph. Lexical in every mode: the CLI loads no embedder, and `semantic` runs the lexical hybrid search (FTS5 BM25, LIKE fallback and fuzzy matching), so `semantic` and `hybrid` do not use embeddings. Use the `monograph_query` MCP tool for embedding search | `-q, --query` (required), `-l, --limit` (default 15), `-m, --mode bm25\|semantic\|hybrid` (default `hybrid`), `--label <type>` (filter by node type such as `Section`, `Function`, `Concept`, `File`) | [`monograph-search.ts`](packages/@monomind/cli/src/commands/monograph-search.ts) |
| `stats` | Displays node counts, edge types and top concepts | `--top <n>` (default 10) | [`monograph-stats.ts`](packages/@monomind/cli/src/commands/monograph-stats.ts) |
| `watch` | Starts a background file watcher that rebuilds incrementally | `--llm` (enrich on rebuild), `--timeout <seconds>` (stop watching after N seconds, for scripted checks) | [`monograph-watch.ts → watchCommand`](packages/@monomind/cli/src/commands/monograph-watch.ts#watchCommand) |
| `lsp` | Starts the Monograph LSP server over stdio, for editor integration | | [`monograph-lsp.ts`](packages/@monomind/cli/src/commands/monograph-lsp.ts) |

Blast-radius analysis is not a CLI subcommand: it is the `monograph_impact` MCP tool (see below), which you can call from the CLI with `monomind mcp exec -t monograph_impact -p '{"name":"<symbol>"}'`.

### `watch` and the build lock

A rebuild holds `.monomind/monograph.db.build-lock` until it finishes. Ctrl+C
during a rebuild exits at once (it no longer waits for the rebuild to end first)
and releases the lock; Ctrl+C between rebuilds prints `Watch stopped.` A build
that exits through `process.exit()` — an MCP server shutting down mid-rebuild,
for example — also releases a lock it still holds. If a previous `watch` was
killed while holding the lock, the next `watch`/`build` takes over a stale lock
automatically: one from a previous boot, one from a different pid namespace
(sandboxed tools give each command its own, with small reused pids — that lock is
stale once its heartbeat has gone silent for 2 minutes), or one in the same pid
namespace whose holder has not refreshed it for 30 minutes. While it waits, it prints
`Rebuild deferred — another build is in progress` naming the holder (e.g.
`pid 1234, running 2m`); after 10 minutes of deferral it stops retrying and
reports which pid and lock file block it. Files changed during the deferral are
picked up on the next change.

---

## Native MCP Tools

The MCP server lists 4 graph tools by default: `monograph_query`, `monograph_brief`, `monograph_impact`, `monograph_context` ([`mcp-client-roster.ts`](packages/@monomind/cli/src/mcp-client-roster.ts), the lean roster of #892). The other 16 in the table below are registered but not listed, so a host such as Claude Code does not offer them: run one with `monomind mcp exec -t <tool> -p '<json>'`. A further 27 advanced tools exist only under `MONOGRAPH_MCP_ADVANCED=1` or `MONOMIND_MCP_FULL=1`. Set `MONOGRAPH_MCP_ADVANCED=1` in the server's `env` to list all 47 graph tools, or `MONOMIND_MCP_PROFILE=core` to list the 8 of the earlier default. The default roster also lists nine knowledge, memory and `org_skill_show` tools the shipped instructions call.

| Tool Name | Key Arguments | Purpose |
|---|---|---|
| `monograph_build` | `path`, `codeOnly`, `force`, `toolAssets`, `compilerResolution` | Build or update the knowledge graph. Returns at once when nothing changed; `force` rebuilds. Omit `codeOnly` to keep the stored scope (`true` removes documents). `compilerResolution: true` enables the opt-in TypeScript compiler pass (remembered per project; `false` turns it off; ~2.48 GB peak process-tree memory vs ~1.05 GB off on this repo). |
| `monograph_query` | `query` (required), `limit`, `label`, `mode`, `scope`, `expandNeighbors`, `damping`, `tokenBudget` | Search by name and by plain-language description. Lexical ranking (BM25 over names and stemmed summaries, LIKE and fuzzy fallback; `mode=bm25` for BM25 only) is fused with semantic similarity once the index has been embedded; `scope` picks code, docs or agents. |
| `monograph_suggest` | `task`, `limit`, `checkStaleness` | Nodes most relevant to a task, with `file:line`; skill library documents rank lower and agent instruction files last. Without `task` it asks for one. |
| `monograph_brief` | `task` (required), `entryPoints` (default 5, max 10), `docs` (default 3, max 10) | Task in plain words to the best code entry points (callers, callees, covering tests), the docs that describe it (skill library documents ranked lower, agent instruction files last), and the blast radius (risk, files, tests to run) of the best function, method or class. Use instead of chaining suggest, context and impact. |
| `monograph_impact` | `name` (required), `nodeId`, `filePath`, `depth`, `category` + [paging](#listings-and-paging) | Blast radius: direct and transitive callers of a symbol (30 by default, production code first, subclasses and implementers ahead), the [tests to run](#tests-to-run) and a risk score. Direct type uses are tagged; what only reaches the symbol through type references, and documents that mention it, are listed apart (`category=types`, `category=documents`) and not counted. When a name matches several definitions the candidates are listed; re-query with `nodeId` or `filePath`. |
| `monograph_context` | `name` (required), `nodeId`, `filePath`, `category` + [paging](#listings-and-paging) | 360-degree view of a symbol: implementers and subclasses first, callers (50 by default), type users (10), callees, imports, importedBy and tests (20 each), community and processes. |
| `monograph_neighbors` | `name`, `nodeId`, `filePath`, `relationFilter`, `includeInbound` (default true) + [paging](#listings-and-paging) | Directly connected nodes with their relation types, 30 per direction by default, with the totals. |
| `monograph_dead_code` | `path`, `categories` + [paging](#listings-and-paging) | Exported functions with no inbound references, code files nothing imports, stale `dist` artifacts, as JSON under 8,000 characters by default. Files re-exported or loaded with `import()` are left out; a candidate named elsewhere is marked `confidence: low` and listed last. Verify candidates before deleting. |
| `monograph_stats` | *(none)* | Node, edge and community counts and index freshness. |
| `monograph_health` | *(none)* | Index freshness as an explicit state (fresh, stale, building, partial, unknown) with indexed revision, scope, dirty-worktree status and last refresh error. |
| `monograph_augment` | `query` (required), `topK`, `format` | Graph-RAG context block for injection into a prompt. |
| `monograph_god_nodes` | `limit` | Most connected real code entities. |
| `monograph_detect_changes` | `baseBranch`, `includeTests`, `offset` | Changes since the merge-base with the base branch (committed, staged, unstaged and untracked) mapped to the symbols the changed lines fall in, with their direct callers, the [tests to run](#tests-to-run) and the unedited dependents of changed signatures. Without `baseBranch` the repository's default branch is used (the remote's, else `main`, `master` or `init.defaultBranch`). Your source is listed first, and `CLAUDE.md`, `AGENTS.md` and `GEMINI.md` last with one symbol row each; untracked agent assets the index does not read (`.claude/`, `.agents/` and the like, and the root files `init` writes) are counted but not listed; `offset` pages every list. |
| `monograph_get_node` | `id` (required) | One node by exact ID or name. |
| `monograph_api_impact` | `routePath` (required), `method` | Blast radius of an HTTP route: finds the handler and walks forward through call edges. |
| `monograph_route_map` | `prefix`, `method`, `includeMiddleware`, `limit` (default 50), `offset` | HTTP routes with their handlers. |
| `monograph_staleness` | `path` | Index freshness against Git HEAD: `commitsBehind`, `status`, `triggered`, plus the evidence. |
| `monograph_watch` | `path` | Start the incremental file watcher (3 s debounce). |
| `monograph_watch_stop` | `path` | Stop the watcher. |
| `monograph_doctor` | *(none)* | Platform diagnostics: Node version, SQLite health, node count, disk space. |

The advanced set adds, among others, `monograph_cypher`, `monograph_shortest_path`, `monograph_community`, `monograph_surprises`, `monograph_rename`, `monograph_serve`, `monograph_snapshot`, `monograph_diff`, `monograph_visualize` and the `monograph_group_*` tools.

`monograph_serve` starts the local graph web server on `127.0.0.1` with a random per-start access token carried in the returned URL's `token` query parameter. Opening that URL (or the 60-second single-use `?code=` URL passed to the browser when `open: true`) sets a port-scoped `HttpOnly`, `SameSite=Strict` session cookie and returns a `no-store`, `no-referrer` 200 page that refreshes to the clean URL; API clients can send `Authorization: Bearer <token>`. Every route requires the token and a localhost `Host` header, and `POST /api/analyze` accepts only the served repository root or a subdirectory inside it (after realpath resolution).

For a symbol of a language whose call edges are missing or partial, `monograph_impact` and `monograph_context` end with a note naming the language: "0 callers" there does not mean unused (matrix: `packages/@monomind/monograph/README.md#call-edge-support`).

`monograph_shortest_path` (`source`, `target`, `maxDepth`, `relations`) takes node ids, `path:Qualified.Name` ids or names, lists the candidates of an ambiguous name, and labels each hop with its relation. `monograph_community` (`id`) lists 30 nodes by default.

### Listings and paging

`monograph_context`, `monograph_impact`, `monograph_neighbors`, `monograph_dead_code` and `monograph_community` show one bounded page, production code before tests, say how many there are, and end a cut list with the arguments that show the rest.

- A symbol is written as `path:Qualified.Name` (a file as its path), with its line range and, where useful, a source line. The id is accepted back as `name` or `nodeId`.
- `limit` and `offset` page the lists; `category` limits `monograph_context` and `monograph_impact` to one list.
- `pathFilter` keeps rows whose file path contains the text.
- `format: "detailed"` adds node ids and longer pages. No answer passes about 8,000 tokens, whatever `limit` asks for.

---

## Tests to run

`monograph_impact`, `monograph_brief` and `monograph_detect_changes` list the tests of a change closest first, each with its tier, and print the commands that run the listed ones (one per package and runner: vitest, jest, mocha, ava, Playwright, `node --test`, `bun test`, pytest, `go test`, RSpec).

| Tier | Weight | The test |
|---|---|---|
| `changed` | 1.00 | was edited itself |
| `direct` | 0.95 | calls or names a changed symbol |
| `coverage` | 0.80 | ran it, by its [coverage report](#per-test-coverage); `stale` when the report is older than the source or the test |
| `transitive` | 0.70 | reaches it through other code (a helper, an intermediate caller, an overridden method) |
| `import` | 0.50 | imports the changed file, or a file calling the change, also by way of re-exports |
| `distant` | 0.20 | only a longer chain of imports, or one through a type reference, leads there |

Within a tier, a test named after a changed file comes first, then fewer hops, more ways of reaching the change, and fewer imports. The answer counts the tests of each tier. A file without a test's name counts only if the nearest vitest or jest configuration includes it (read as text; patterns that are not literal are ignored). The selection comes from static analysis and any coverage: it does not see tests that read a file, spawn a process or load a module by a computed name, so run the whole suite before calling a change green.

After edits, `monograph_detect_changes` also lists, for each function, method, class or type whose signature changed or which was removed, the callers, overrides and tests that were **not** edited (and, for a removed symbol, the importing files that still name it).

### Per-test coverage

A build reads the reports under `.monomind/test-coverage/` (lcov `.info`/`.lcov`, or `NODE_V8_COVERAGE` `.json`) and links each test to the functions it ran. Nothing is collected for you. A report belongs to the test its lcov `TN:` names, else the test its directory spells, so one run per test file is enough:

```bash
t=src/billing.test.ts   # repository-relative
npx vitest run "$t" --coverage.enabled --coverage.reporter=lcovonly \
  --coverage.reportsDirectory=".monomind/test-coverage/$t"
# node:test
NODE_V8_COVERAGE=".monomind/test-coverage/$t" node --test "$t"
```

In a monorepo, run from the package and point the directory at the repository root's `.monomind`. V8 offsets of a script with a source map are not translated: such a report links the test to the file only. A report older than its source or test is used by function name and marked stale. `monomind monograph build` picks up new or changed reports.

## Blast Radius Calculation (`monograph_impact`)

The blast radius calculator evaluates the ripple impact of modifying a specific symbol:

```bash
# Blast radius of one symbol, up to depth 3
monomind mcp exec -t monograph_impact -p '{"name":"loadParser","depth":3}'
```

It walks callers breadth-first and returns a risk score with the affected downstream symbols and files.

---

## Freshness & Staleness Detection

Monograph checks graph freshness against Git commits (`git rev-parse HEAD` vs `last_commit_hash` in `index_meta` table). When commits drift, `monograph_staleness` reports stale file paths needing re-indexing.
