# Monograph Subsystem Concept & Architecture (`@monoes/monograph`)

> Public reference for Monograph, Monomind's codebase knowledge graph subsystem.
> Architectural guide and technical reference for `@monoes/monograph` (CLI integration `@monoes/monomindcli`).

---

## Executive Overview

Monomind Monograph (`@monoes/monograph`; version in its [package.json](packages/@monomind/monograph/package.json)) is an in-process, SQLite-backed codebase knowledge graph subsystem. It parses source files into ASTs using Tree-sitter, extracts code symbols and structural relationships into SQLite database tables, performs graph analysis (blast radius calculation, one-hop neighbor-expansion reranking, central god nodes detection, graph surprisingness, and community clustering), tracks graph freshness via Git commits and file content hashing, and exposes native MCP tools for agentic code intelligence.

Use Monograph for change safety — tracing callers, importers, blast radius and affected tests before editing a symbol — rather than as a replacement for grep during file search. On a 30-task localisation eval, graph tools did not beat plain grep on file discovery ([December 2026 eval report](https://github.com/monoes/monomind/blob/main/doc/reports/graph-agent-eval-2026-12.md)).

Defined in `packages/@monomind/monograph/` ([package.json](packages/@monomind/monograph/package.json)) and integrated into CLI MCP tools under `packages/@monomind/cli/src/mcp-tools/monograph/` (`monograph-tools.ts` is a re-export shim).

---

## 1. Tree-sitter AST Parsers & Extractor Infrastructure

Monograph uses Tree-sitter for deterministic, full-fidelity AST symbol extraction across 25 file extensions, with a regex-based parser fallback for 5 additional languages.

### Supported Language Extensions (33 total)

- **Tree-sitter AST Engine (25 extensions)**: `.ts`, `.tsx`, `.js`, `.jsx`, `.mjs`, `.cjs`, `.py`, `.go`, `.rs`, `.java`, `.c`, `.h`, `.cpp`, `.cc`, `.cxx`, `.hpp`, `.hxx`, `.cs`, `.rb`, `.swift`, `.php`, `.vue` (isolated `<script>` blocks), `.kt`, `.kts`, `.dart` ([`loader.ts → loadConfig`](packages/@monomind/monograph/src/parsers/loader.ts#loadConfig)).
- **Call extraction for C, C++ and C# (#916)**: `.c`/`.h`, `.cpp`/`.cc`/`.cxx`/`.hpp`/`.hxx` and `.cs` files now yield call-site edges (not only symbols), resolved through per-language scope resolution ([`tree-calls-c.ts`](packages/@monomind/monograph/src/parsers/tree-calls-c.ts), [`tree-calls-cpp.ts`](packages/@monomind/monograph/src/parsers/tree-calls-cpp.ts), [`tree-calls-csharp.ts`](packages/@monomind/monograph/src/parsers/tree-calls-csharp.ts)), so `monograph_context` and `monograph_impact` show callers and blast radius for them.
- **Regex Fallback Extractor (5 languages)**: Scala (`.scala`, `.sc`), Lua (`.lua`), Zig (`.zig`), PowerShell (`.ps1`, `.psm1`), Elixir (`.ex`, `.exs`) ([`language-parsers.ts → extractSymbolsForLanguage`](packages/@monomind/monograph/src/parsers/language-parsers.ts#extractSymbolsForLanguage)).

### Parser & Extraction Workflow
1. **`getParser(ext)`** ([`loader.ts → getParser`](packages/@monomind/monograph/src/parsers/loader.ts#getParser)): Dynamically loads and caches Tree-sitter parsers per file extension.
2. **`parseFile(...)`** ([`loader.ts → parseFile`](packages/@monomind/monograph/src/parsers/loader.ts#parseFile)): Isolates script content in single-file components (`.vue`) before passing to Tree-sitter.
3. **`extractSymbols()`** ([`extractor.ts → extractSymbols`](packages/@monomind/monograph/src/parsers/extractor.ts#extractSymbols)): Traverses the Tree-sitter syntax tree, creates root `File` nodes, matches node types against language config rules (`classNodeTypes`, `functionNodeTypes`, `methodNodeTypes`, `structNodeTypes`), and generates symbol nodes and `CONTAINS` edges.

---

## 2. Graph Database & SQLite Schema

Monograph persists the codebase graph in an embedded SQLite database (`.monomind/monograph.db`) with FTS5 trigram search and automated triggers.

Defined in `packages/@monomind/monograph/src/storage/schema.ts`:

| Table | Primary Columns & Types | Purpose |
|---|---|---|
| `nodes` | `id (PK)`, `label`, `name`, `norm_label`, `file_path`, `start_line`, `end_line`, `community_id`, `is_exported`, `language`, `properties` | Code symbols, files, folders, and conceptual nodes. |
| `edges` | `id (PK)`, `source_id (FK)`, `target_id (FK)`, `relation`, `confidence`, `confidence_score`, `weight`, `reason`, `evidence` | Directed relationships between nodes. |
| `communities` | `id (PK)`, `label`, `size`, `cohesion_score` | Leiden community clusters (Louvain only if Leiden fails). |
| `index_meta` | `key (PK)`, `value` | Commit metadata (e.g. `last_commit_hash`). |
| `nodes_fts` | FTS5 Virtual Table (`name`, `norm_label`, `file_path`) | Trigram-tokenized full-text search with SQLite auto-sync triggers (`FTS_SYNC_TRIGGERS`). |
| `node_embeddings` | `node_id (PK)`, `text_hash`, `vec` (int8 × 384) | Sentence embeddings of the summary text (`Snowflake/snowflake-arctic-embed-xs`, run locally). Filled by `embedPending` — incrementally, keyed by a hash of the text, resumable — in the background after a build or with `monomind monograph embed`; never by the build itself. `index_meta.embedding_model` invalidates every vector when the model changes. |
| `node_summaries_fts` | FTS5 Virtual Table (`node_id`, `text`), `porter unicode61` | Stemmed natural-language handle on every code symbol and file: the words of its name, leading comment (JSDoc, `//`, `#`, docstring) and location — and, for agents and skills, their frontmatter. Rebuilt by the `summaries` phase each build; lets "which agent should handle a task" reach `pickAgents`. |
| `node_bodies_fts` | Contentless FTS5 Virtual Table (`name`, `summary`, `body`), `porter unicode61` | The words of each code symbol's body, identifiers kept whole and split into parts (`overdraftPenalty` → `overdraftpenalty overdraft penalty`). Bodies are cut along the parsed symbol spans (a function keeps its locals, a class what its methods do not own, the file the rest, imports dropped), in pieces of about 1600 characters; no copy of the source is stored. Rebuilt by the `summaries` phase. |
| `node_bodies` | `rowid (PK)`, `node_id` | The node each row of `node_bodies_fts` belongs to. |

---

## 3. Node Labels & Relationship Types

### Code & Graph Node Labels
- **AST / Code**: `File`, `Folder`, `Function`, `Class`, `Method`, `Interface`, `Variable`, `Struct`, `Enum`, `Macro`, `Typedef`, `Union`, `Namespace`, `Trait`, `Impl`, `TypeAlias`, `Const`, `Static`, `Property`, `Record`, `Delegate`, `Annotation`, `Constructor`, `Template`, `Module`, `Process`, `Route`, `Community`.
- **Knowledge & Concept**: `Concept`, `Section`, `Document`, `Tool`, `Entity`, `Field`.
- **Agents**: `Agent` and `Skill`, read only when tool-asset indexing is on (off by default; see `monograph_build` in §6) by the `agent-registry` phase from the root `.claude/agents/**` and `.claude/skills/*/SKILL.md` frontmatter (`.claude/` is not file-scanned because it is mirrored into several platform trees). Their `REFERENCES` edges point at the repository files their text names.

### Edge Relationship Kinds (`EdgeRelation`)
- **Code & Structural**: `CONTAINS`, `DEFINES`, `CALLS`, `IMPORTS`, `RE_EXPORTS`, `EXTENDS`, `IMPLEMENTS`, `HAS_METHOD`, `HAS_PROPERTY`, `ACCESSES`, `METHOD_OVERRIDES`, `METHOD_IMPLEMENTS`, `MEMBER_OF`, `STEP_IN_PROCESS`, `HANDLES_ROUTE`, `FETCHES`, `HANDLES_TOOL`, `ENTRY_POINT_OF`, `WRAPS`, `QUERIES`, `REFERENCES`, `PARENT_SECTION`, `TAGGED_AS`, `HAS_FIELD`, `TESTS` (test `File` → the file it imports, or the symbol its code calls; `INFERRED`, rebuilt from the committed `IMPORTS`/`CALLS` edges by the `tests-edges` phase).
- **Semantic & Document**: `CO_OCCURS`, `DESCRIBES`, `CAUSES`, `CONTRASTS_WITH`, `PART_OF`, `RELATED_TO`, `USES`, `STRUCTURALLY_SIMILAR`.

In JavaScript and TypeScript, `EXTENDS` and `IMPLEMENTS` come from heritage clauses and a `REFERENCES` edge with the reason `type reference` links the symbol around a type name to the class, interface, type alias or enum it names. Names are followed through the imports and re-exports; one that resolves to nothing in the repository (a global, an outside package, a mixin call) gets no edge. Both are `EXTRACTED` with a score of `0.9`.

Call edges are not extracted for every parsed language: TypeScript, JavaScript, Python, Java, Rust, Go, C#, C and C++ have syntax-tree call edges; the remaining parsed languages do not. `monograph_impact` and `monograph_context` say so in an answer about a symbol of such a language; the matrix is in `packages/@monomind/monograph/README.md#call-edge-support`.

### Confidence Levels
Each edge carries a label and a score set by the phase that wrote it. The label says how the edge was obtained; it does not prove the edge is right, and call targets are resolved by name-based rules in every language.

- `EXTRACTED`: read from the source and resolved by a direct rule. A call gets it (score `0.75`) when its target was found in the same file, through an import, or on `this`. TypeScript, JavaScript, Python, Java, Rust, Go, C#, C and C++ call sites come from the syntax tree.
- `INFERRED`: one step further from the source, such as a call resolved from the receiver's type (score `0.7`) or a route handler found in an imported file.
- `AMBIGUOUS`: a guess, such as a call matched by name alone (score `0.2`). Impact, context, tests and processes do not follow these calls.

---

## 4. Blast Radius Calculation

`monograph_impact` ([`impact-tools-blast.ts → monographImpactTool`](packages/@monomind/cli/src/mcp-tools/monograph/impact-tools-blast.ts#monographImpactTool)) calls [`impact.ts → getMonographImpact`](packages/@monomind/monograph/src/mcp-tools/impact.ts#getMonographImpact):

- **Traversal**: reverse BFS from the symbol over **incoming** `CALLS`, `IMPORTS`, `REFERENCES`, `EXTENDS`, `IMPLEMENTS` and `RE_EXPORTS` edges, that is, its callers, importers, subclasses, implementers and type users, to depth 3 by default (at most 6).
- **Dispatch**: a method that overrides or implements a base class or interface member also takes that member's callers, listed apart as "via `Type.method`", and so do the calls on a union-typed receiver. `super.m()` calls, and `this.m()` calls from a sibling class, are left out. The answer marks an overriding method as possibly incomplete.
- **Value references**: a function passed on as a value (a `REFERENCES` edge with the reason `value reference`, JavaScript and TypeScript) is listed as that, not as a caller.
- **Result**: callers by depth, affected files, affected tests (from `TESTS` edges; distant affected tests are omitted by default with an omitted count, pass `includeDistant: true` to include them) and a risk score of `min(log2(callers + 1), 10) / 10`.
- A name that matches several definitions returns the candidates instead of picking one.

---

## 5. Graph Freshness & Staleness Detection

Monograph detects likely staleness in two ways. They reduce the chance of serving an outdated graph; they do not guarantee the index matches the working tree — see the limitations below before relying on a freshness result:

1. **Git Commit Hash Verification** ([`git-staleness.ts → checkStaleness`](packages/@monomind/monograph/src/staleness/git-staleness.ts#checkStaleness)):
   Compares `last_commit_hash` in `index_meta` against `git rev-parse HEAD`. If different, runs `git diff --name-only <indexed>..HEAD` and lists the changed files (`changedSince`) in the staleness report. It also runs `git status --porcelain` and compares each file with what the build read: a build records the content of every path that differed from HEAD (`index_meta.build_worktree`, [`worktree-state.ts`](packages/@monomind/monograph/src/staleness/worktree-state.ts)).
2. **Live File System Watcher** (`monograph_watch`, [`mcp-tools/monograph/build-tools.ts → monographWatchTool`](packages/@monomind/cli/src/mcp-tools/monograph/build-tools.ts#monographWatchTool), backed by [`packages/@monomind/monograph/src/watch/watcher.ts`](packages/@monomind/monograph/src/watch/watcher.ts)):
   Listens for file system change events and keeps the graph in sync during an active editing session, with two timers:
   - **Rebuild on change** ([`orchestrator.ts → buildIncrementalAsync`](packages/@monomind/monograph/src/pipeline/orchestrator.ts#buildIncrementalAsync)) — `monograph build`, `monograph watch` and automatic rebuilds use Merkle-tree incremental sync (`sync: true`) to re-read only changed files while preserving full-build parity (pass `--force` to force a full rebuild); warm MCP reads no longer block waiting for embedding or the freshness check. Code files and documents (`.md`, `.mdx`, `.txt`, `.rst`, `.pdf`) trigger it; documents do not for a code-only index, and neither does the build's own `GRAPH_REPORT.md` (or `MONOGRAPH_REPORT_PATH`).
   - **Builds run outside the MCP server** ([`mcp-tools/monograph/build-process.ts → buildInChild`](packages/@monomind/cli/src/mcp-tools/monograph/build-process.ts#buildInChild)) — `monograph_build`, the watcher and the staleness-triggered refresh each build in a child process, so queries keep being answered from the last committed graph. A failed or killed build is named by the next answer's freshness line.
   - **`FULL_REBUILD_IDLE_MS = 60_000`** ([`watch/watcher.ts → FULL_REBUILD_IDLE_MS`](packages/@monomind/monograph/src/watch/watcher.ts#FULL_REBUILD_IDLE_MS)) — after 60s of no further file-change events, the watcher schedules one deferred full rebuild to refresh the aggregate phases (communities, god nodes, surprises, churn, report).

   The watcher also auto-stops after 30 minutes without a change (`idleTimeoutMs`, default `30 * 60_000`), which is separate from the two timers above.

The parse cache is not a freshness check: a build that is not skipped as current runs the full pipeline, and `.monomind/parse-cache` ([`extraction-cache.ts → ExtractionCache`](packages/@monomind/monograph/src/cache/extraction-cache.ts#ExtractionCache)) only spares unchanged files a second extraction.

### Known freshness limitations

The report's `isStale` field reflects commit divergence only. Its `state` field (`fresh`, `stale`, `building`, `partial` or `unknown`) is the freshness verdict:

- **Files that differ from what was indexed** make `state` `stale` even when `last_commit_hash` equals `HEAD` (`isStale` stays false): edits, additions and deletions since the build, including reverting or stashing an uncommitted edit the build read. `unreflectedPaths` and `unreflectedFileCount` name them; `dirtyWorktree`, `dirtyPaths` and `dirtyFileCount` describe the uncommitted paths, which are fresh while they keep the indexed content. Paths the indexer never reads do not count.
- **When Git is unavailable**, or the worktree cannot be read, `state` is `unknown`, never `fresh`.
- **`fresh`** requires the indexed commit to match `HEAD`, files that hold the indexed content, no source missing from the graph and no refresh error. Recovered syntax errors and source files over the size limit do not change the state; `monograph_health` lists them. Files no parser reads, such as binaries, are not warnings.
- **`partial`** means source is missing: a grammar or language failed to load, or a source file could not be read or parsed (`missingSources`, `missingSourceCount`), or the last refresh failed. An incremental build does not retry missing source; `force` does.
- **Source quotes** in listings come from the caller's checkout (a linked worktree's own files when it reads the main checkout's index). A file that differs from the indexed one is named as changed instead of quoted.
- **A watcher is not always running.** It only narrows the window during an active
  watch session; none runs by default.

When coverage or freshness matters for a decision, read `state` rather than `isStale`, and
verify against the files themselves rather than relying on the graph alone.

---

## 6. MCP Tools Suite (Selected `monograph_*` Tools)

`packages/@monomind/cli/src/mcp-tools/monograph-tools.ts` is now an 8-line backward-compat
re-export shim — the real implementations live in individual files under
`packages/@monomind/cli/src/mcp-tools/monograph/`. The 16 tools below are selected examples,
not a curated "top 15" or a meaningful tier — see the note after the list for the real
category boundary (default vs. advanced-gated):

Arguments are checked before a tool runs: `relationFilter`, `label`, `category`, `scope`, `mode` and `format` are read in any case and an unknown value is refused with the accepted ones, as is a `limit`, `offset` or `depth` that is not a number in range. A symbol name may be `Class.method`. A wrong `filePath` or `nodeId`, and a filter that excludes everything, is named in the answer.

1. `monograph_build` ([`build-tools.ts → monographBuildTool`](packages/@monomind/cli/src/mcp-tools/monograph/build-tools.ts#monographBuildTool)): Builds or rebuilds the knowledge graph. It returns without writing when the index is current (`force: true` rebuilds): it matches HEAD and the files hold what was indexed, the last build finished, no refresh has failed since, and it was built by the installed extractor with the settings asked for (parser warnings do not force a build). Otherwise the full pipeline runs, with the parse cache (`.monomind/parse-cache`) letting unchanged files skip re-extraction.
   - **Tool-managed assets** (`.pi/` and the Agent/Skill definitions under `.claude/`) are left out of the graph by default. A project opts in with `monomind monograph build --tool-assets` or `monograph_build toolAssets:true` (`--no-tool-assets` / `toolAssets:false` opts out). The choice is stored in the project's `index_meta` (`tool_assets`), like the code-only scope, so watcher, hook and auto-freshen rebuilds that state nothing keep it; `monograph_stats` and `doctor -c graph-freshness` show whether it is on.
   - **TypeScript compiler resolution** (`monomind monograph build --compiler` or `monograph_build compilerResolution:true`) is off by default and requires `typescript` in the project or host. It runs before communities, processes, god nodes, and suggestions, and only confirms or adds `CALLS`/`REFERENCES` edges (heuristic edges are never deleted). The choice is persisted in `index_meta` (`compiler_resolution`) so subsequent plain builds, syncs, and watcher rebuilds keep it until disabled with `--no-compiler` or `compilerResolution:false`. Measured on this repo, peak memory across the whole process tree is **2.48 GB** vs **1.05 GB** off (including the 1.47 GB native TypeScript child process), and wall time rises from 24 s to 43 s.
2. `monograph_watch` ([`build-tools.ts → monographWatchTool`](packages/@monomind/cli/src/mcp-tools/monograph/build-tools.ts#monographWatchTool)): Starts the live file-watcher described in §5.2 above.
3. `monograph_query` ([`query-tools-search.ts → monographQueryTool`](packages/@monomind/cli/src/mcp-tools/monograph/query-tools-search.ts#monographQueryTool)): BM25/FTS search over names plus stemmed symbol summaries. By default (`expandNeighbors`) it adds what is one edge from a hit as supporting context, listed apart from the direct matches, which keep the search's order: a neighbor takes `damping` (0.5) of the hit's score as a caller, 0.8 of that as its container and 0.2 of it as a callee, less when it has more than 25 edges. Guessed calls, imports, type references and documents are not followed. This is not PageRank: nothing iterates. `scope` picks the part of the graph: `auto` (default) lists code first and fills with docs — a docs-flavoured query reverses that, a multi-word question that names an agent or skill puts agents first; `code`, `docs`, `agents` restrict (docs-scope search also matches words from the document body, not only titles and headings); `all` ranks by relevance alone. Test files rank below the code they exercise unless the query mentions tests. A query of two or more words also searches code bodies (`node_bodies_fts`, BM25), fused with the name-and-summary ranking by reciprocal rank at half its weight; the two best body matches rank no lower than a name match in sixth place, and variables a module does not export are down-weighted. Questions that mention an agent or a skill, and single-token queries, do not search bodies. When vectors exist, lexical and semantic rankings are fused by reciprocal rank (`searchGraphFused`): a one-token query favours lexical and pins an exact name match first, a sentence favours semantic. Keyword search's two best hits are never dropped by the fusion (a sentence that contains a real name keeps its keyword match). With no model, no vectors yet, or `MONOGRAPH_EMBED=0` it is lexical only — never an error. During a first embedding pass, semantic search waits until 90% coverage is reached before enabling vectors (keeping vectors active during catch-up after a completed pass); `monomind doctor -c graph-semantic`, `monograph_stats`, and `monograph_health` report coverage and keyword-only status. The ~88 MB model is never downloaded implicitly: without it on disk semantic search stays off (`monomind download-embeddings` installs it; `MONOGRAPH_ALLOW_DOWNLOAD=1` lets the background job fetch it).
4. `monograph_stats` ([`health-tools.ts → monographStatsTool`](packages/@monomind/cli/src/mcp-tools/monograph/health-tools.ts#monographStatsTool)): Reports node/edge totals and the last build's manifest — generation, duration, scope, identity version, nodes per label, edges per relation, summarized symbols and parse warnings (`index_meta.manifest`).
5. `monograph_health` ([`health-tools.ts → monographHealthTool`](packages/@monomind/cli/src/mcp-tools/monograph/health-tools.ts#monographHealthTool)): Reports index freshness as an explicit state (fresh / stale / building / partial / unknown) with the indexed revision, source scope, dirty-worktree status, parser warnings and last refresh error.
6. `monograph_god_nodes` ([`query-tools-graph.ts → monographGodNodesTool`](packages/@monomind/cli/src/mcp-tools/monograph/query-tools-graph.ts#monographGodNodesTool)): Identifies central high-degree code symbols (architectural hubs); files, processes, documents and test code are not ranked.
7. `monograph_get_node` ([`query-tools-nav.ts → monographGetNodeTool`](packages/@monomind/cli/src/mcp-tools/monograph/query-tools-nav.ts#monographGetNodeTool)): Retrieves attributes and edge connections for a specific node.
8. `monograph_shortest_path` ([`query-tools-graph.ts → monographShortestPathTool`](packages/@monomind/cli/src/mcp-tools/monograph/query-tools-graph.ts#monographShortestPathTool)): Breadth-first search for the shortest path between two symbols, given as names or ids, with each hop's relation; guessed calls are used only when there is no other path, and marked.
9. `monograph_community` ([`group-tools.ts → monographCommunityTool`](packages/@monomind/cli/src/mcp-tools/monograph/group-tools.ts#monographCommunityTool)): Inspects the Leiden community clusters.
10. `monograph_surprises` ([`group-tools.ts → monographSurprisesTool`](packages/@monomind/cli/src/mcp-tools/monograph/group-tools.ts#monographSurprisesTool)): Detects unusual cross-boundary coupling and non-obvious dependencies.
11. `monograph_brief` ([`brief-tool.ts → monographBriefTool`](packages/@monomind/cli/src/mcp-tools/monograph/brief-tool.ts#monographBriefTool)): One call from a task in plain words to the best code entry points (with their declarations, callers, callees and covering tests), the docs that describe it, and the blast radius — risk, files and tests to run — of the best function or class. Start here instead of chaining suggest, context and impact. With keyword search only, a question's entry points are ranked by reciprocal-rank fusion of the search order and (at a twentieth of its weight) which candidates the other candidates call; with embeddings the search order is kept. `tokenBudget` caps the answer: entry points are kept first, then the blast radius, callers, callees and tests, docs, and test commands, and the answer says how many parts it left out.
12. `monograph_suggest` ([`query-tools-search.ts → monographSuggestTool`](packages/@monomind/cli/src/mcp-tools/monograph/query-tools-search.ts#monographSuggestTool)): Recommends relevant code files for task prompts.
13. `monograph_staleness` ([`health-tools.ts → monographStalenessTool`](packages/@monomind/cli/src/mcp-tools/monograph/health-tools.ts#monographStalenessTool)): Checks graph freshness against the Git HEAD commit.
14. `monograph_context` ([`query-tools-nav.ts → monographContextTool`](packages/@monomind/cli/src/mcp-tools/monograph/query-tools-nav.ts#monographContextTool)): Assembles deep multi-hop graph context for LLM prompts: callers, callees, imports, the tests that cover the symbol, its community and processes.
15. `monograph_impact` ([`impact-tools.ts → monographImpactTool`](packages/@monomind/cli/src/mcp-tools/monograph/impact-tools.ts#monographImpactTool)): Computes change blast radius, affected downstream files and the tests to run (`affectedTests`, from `TESTS` edges).
16. `monograph_cypher` ([`query-tools-graph.ts → monographCypherTool`](packages/@monomind/cli/src/mcp-tools/monograph/query-tools-graph.ts#monographCypherTool)): Executes custom subset Cypher pattern queries against the SQLite graph.

> **The 16 tools listed above are not a meaningful subset — they're carried over from an
> earlier, smaller version of this section, not a deliberately curated "most important" or
> "most used" list.** The real, principled category boundary is default vs. advanced-gated.
> The full registry
> ([`mcp-tools/monograph/index.ts`](packages/@monomind/cli/src/mcp-tools/monograph/index.ts)) registers **20 tools by default** (4 of them listed in
> `tools/list`) plus **27 more gated behind `MONOGRAPH_MCP_ADVANCED=1` or `MONOMIND_MCP_FULL=1`** — 47 total. Of the 16 above, `monograph_shortest_path`,
> `monograph_community`, `monograph_surprises`, and `monograph_cypher` happen to be in the
> advanced-gated set ([`index.ts → advancedMonographTools`](packages/@monomind/cli/src/mcp-tools/monograph/index.ts#advancedMonographTools)); the other 12 are in the default set. The
> remaining ~31 tools (including `monograph_doctor`, `monograph_dead_code`, `monograph_rename`,
> `monograph_wiki`, the `monograph_group_*` family, `monograph_agent_*` family, and more)
> aren't individually catalogued here yet.

### Graph context after a hint (`MONOMIND_HINT_CONTEXT=1`)

Off by default. With `MONOMIND_HINT_CONTEXT=1`, the pre-search and pre-bash hooks add one `[MONOGRAPH_CONTEXT]` block after a `[MONOGRAPH_HINT]` line: the node's line range and enclosing symbol, up to 3 non-test callers, 2 tests and 3 importers. Only edges with a confidence score of 0.5 or more count (`MONOMIND_HINT_CONTEXT_THRESHOLD` overrides it), `AMBIGUOUS` calls never do, names and paths are clipped, and the block is capped at 150 tokens (`600` characters at 4 chars/token; `MONOMIND_HINT_CONTEXT_MAX_TOKENS` overrides it). Any graph error leaves the one-line hint, and block query latency is recorded under `hint-context` in `.monomind/metrics/hook-latency.json`. The A/B result that keeps it off is in `doc/reports/graph-agent-eval-2026-12.md`.

---

## 7. LSP Server

Monograph ships a Language Server Protocol server as a real, separate capability from the
MCP tool suite above:

- **Removed exports (#885, breaking for importers):** 141 value exports and 65 types left the `@monoes/monograph` index, along with `src/cli/eval-server.ts` and `src/graph/loader.ts`, which only they reached. Nothing in this repository imported them; the CHANGELOG lists each name with its replacement (for example `searchGraphFused`). Code outside the repository that imported one of them must switch before upgrading.
- **Package export:** `@monoes/monograph` exposes a dedicated `./lsp` subpath
  ([`package.json`](packages/@monomind/monograph/package.json): `import "@monoes/monograph/lsp"` resolves to `dist/src/lsp/server.js`).
- **CLI subcommand:** `monomind monograph lsp` ([`commands/monograph-lsp.ts → lspCommand`](packages/@monomind/cli/src/commands/monograph-lsp.ts#lspCommand)) starts it.
- **Source:** [`packages/@monomind/monograph/src/lsp/server.ts`](packages/@monomind/monograph/src/lsp/server.ts).
- **What it serves:** diagnostics only, read from the graph when the server starts and published when the client sends `initialized`: files with many incoming dependencies (`god-node`), `STRUCTURALLY_SIMILAR` pairs (`structurally-similar`) and files an annotator marked unreachable (`unreachable-file`; the build does not compute this). It offers no hover, code lens or code actions.
- **Test coverage:** [`tests/monograph/lsp/server.test.ts`](tests/monograph/lsp/server.test.ts).


---

## Monograph at a glance (moved from the README)

Before touching any file, Monomind queries **Monograph** — a SQLite-backed knowledge graph of your entire codebase. Nodes are files, classes, and functions. Edges are imports, calls, and dependencies.

```bash
/mastermind:understand          # build the graph (extras pack: monomind packs add extras)
/mastermind:graph-status        # nodes · edges · freshness

# Inside Claude Code, Monograph runs automatically:
# → "what files does auth.ts import?"
# → "what breaks if I change UserService?"
# → "find all callers of validateToken()"
```

4 Monograph MCP tools listed by default, 47 with `MONOGRAPH_MCP_ADVANCED=1`. Impact analysis. Change detection.

The MCP server advertises a lean <!-- doc-count:mcp-tools-default -->16<!-- /doc-count:mcp-tools-default --> tools by default (four graph tools, `pick`, `monomind_tool_search` and the ten knowledge, memory and `org_skill_show` tools the shipped instructions call) to keep Claude's context small. Every other tool stays callable by name, and `monomind_tool_search` finds it; `MONOMIND_MCP_PROFILE=core` advertises <!-- doc-count:mcp-tools-core -->23<!-- /doc-count:mcp-tools-core -->. `MONOMIND_MCP_FULL=1` advertises all <!-- doc-count:mcp-tools-full -->232<!-- /doc-count:mcp-tools-full --> ([MCP server](../concepts/mcp-server.md)).
