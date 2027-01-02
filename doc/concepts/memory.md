# Memory Systems

> Monomind has two memory layers that work together: a local pattern store (SQLite, JSON fallback) with episodic recall (the hot path — no vector database involved) and Monograph (code knowledge graph). Each serves a different retrieval pattern.

---

## Overview

```
┌─────────────────────────────────────────────────────────────────────┐
│                         MEMORY ARCHITECTURE                         │
│                                                                      │
│  Pattern store + episodic    Monograph (code graph)                 │
│  patterns.db (or .json),     .monomind/monograph.db                 │
│  (.monomind/neural/),        SQLite + dependency graph              │
│  episodic/episodes.jsonl                                             │
│         ↓ recall injected at prompt time                            │
└─────────────────────────────────────────────────────────────────────┘
```

---

## 1. Memory Palace (removed)

The Memory Palace helper (`.claude/helpers/memory-palace.cjs`) was removed in [#417](https://github.com/monoes/monomind/issues/417): nothing ever wrote its drawers, so its session-start injection was always empty. `monomind init` no longer installs it; only the legacy `memory edit --source palace` and `memory delete --source palace` options still read and rewrite `.monomind/palace/drawers.jsonl`. An older project may still have that directory; it is safe to delete.

---
## 2. Memory Subsystem Architecture (v3.0.0 Schema)

**Schema Architecture**: Embedded SQLite database operating in **WAL mode** (`PRAGMA journal_mode = WAL`). Only the CLI's legacy `.swarm/memory.db` is set to `chmod 0600` (owner read/write) after each write; the bridge's `memory.db` and the global brain get no explicit file mode. Supports standalone `@monoes/memory` core schema (schema version **4** — `SCHEMA_VERSION` constant, [`sql-schema.ts → SCHEMA_VERSION`](packages/@monomind/memory/src/sql-schema.ts#SCHEMA_VERSION), applied via `PRAGMA user_version`) — **5 tables**: `memory_entries`, `memory_embeddings`, `memory_entry_tags`, `agent_reads`, plus the FTS5 full-text virtual table `memory_entries_fts` ([`sql-schema.ts → createFTS5Index`](packages/@monomind/memory/src/sql-schema.ts#createFTS5Index), added for issue #66) — and CLI project memory schema (v3.0.0, 9 tables at [`memory-schema.ts → MEMORY_SCHEMA`](packages/@monomind/cli/src/memory/memory-schema.ts#MEMORY_SCHEMA): `memory_entries`, `patterns`, `pattern_history`, `trajectories`, `trajectory_steps`, `migration_state`, `sessions`, `vector_indexes`, `metadata`).

### Schema versions

The `@monoes/memory` store (the bridge's `memory.db` under `~/.monomind/projects/<name>-<hash>/lancedb/` and the global brain) is versioned by numbered migrations ([`sql-schema.ts → initializeSchema`](packages/@monomind/memory/src/sql-schema.ts#initializeSchema), runner in [`schema-migrations.ts → runMigrations`](packages/@monomind/memory/src/schema-migrations.ts#runMigrations)). Applied migrations are recorded in a `schema_migrations` table, one row per migration, each applied in its own transaction:

| Version | Migration |
|---------|-----------|
| 1 | Canonical tables and indexes |
| 2 | Copy legacy inline `memory_entries.embedding` into `memory_embeddings` (the column is kept) |
| 3 | Dedupe `(namespace, key)` and add the unique index |
| 4 | FTS5 index `memory_entries_fts` with its sync triggers |

- A store last written by a release before the runner (`PRAGMA user_version` 4, no `schema_migrations`) is recorded at version 4 without any migration running, so none of its rows change.
- A store whose `schema_migrations` names a version this build does not know was written by a newer monomind and is refused with `MEMORY_SCHEMA_TOO_NEW`.
- `PRAGMA user_version` stays at 4 for older releases, which gate their repairs on it.
- The CLI's legacy fallback database (`.swarm/memory.db`, `MEMORY_SCHEMA`) is a separate file with its own schema and does not use these migrations.

### Key Memory Stores

| Store Type | Namespace / Location | Implementation File | Feature Highlights |
|---|---|---|---|
| **Episodic & Semantic** | Namespace `default` (or custom) in `memory_entries` | [`memory-crud.ts → storeEntry`](packages/@monomind/cli/src/memory/memory-crud.ts#storeEntry), [`memory-bridge-store.ts → bridgeStoreEntry`](packages/@monomind/cli/src/memory/memory-bridge-store.ts#bridgeStoreEntry) | Access counts, plus usage weights kept in entry metadata (`feedback_weight`, an EWMA defaulting to `0.5`, and `frequency_weight`). The legacy `.swarm/memory.db` schema also has `decay_rate`/`confidence`/`importance_score` columns, but nothing applies them to entries. |
| **Pattern Store** | `patterns` table & `.swarm/sona-patterns.json` | [`sona-optimizer-types.ts → LearnedPattern`](packages/@monomind/cli/src/memory/sona-optimizer-types.ts#LearnedPattern), [`memory-schema.ts → MEMORY_SCHEMA`](packages/@monomind/cli/src/memory/memory-schema.ts#MEMORY_SCHEMA) | Learned task routing patterns based on keyword extraction, success/failure counts, and EWC-inspired importance weighting (squared-embedding proxy — not Fisher information) (`.swarm/ewc-fisher.json`). |
| **Second Brain document index** | `memory_entries` (`doc:<hash>:<chunk>`) in namespace `knowledge:<scope>` | [`document-chunking.ts → chunkDocumentInline`](packages/@monomind/cli/src/knowledge/document-chunking.ts#chunkDocumentInline), [`bm25-index.ts → Bm25Index`](packages/@monomind/cli/src/memory/bm25-index.ts#Bm25Index) | Multi-format document ingestion, content-hash chunking, keyword search through SQLite FTS5 (Okapi BM25 in JS only as a fallback). Stores chunks and metadata only — no entity extraction. |
| **Memory knowledge graph** | `kg:nodes`, `kg:edges`, `rules` in `memory_entries` | [`memory-kg-names.ts → resolveEntity`](packages/@monomind/cli/src/memory/memory-kg-names.ts#resolveEntity), [`memory-kg-names.ts → resolveEntity`](packages/@monomind/cli/src/memory/memory-kg-names.ts#resolveEntity) | Cognee-style concept triplets. Nodes: `n:<hash of type + name>`, Edges: `e:<hash of src + relation + dst>` (identity scheme v2, `KG_ID_VERSION`; legacy `n:<name>` / `e:<src>\|<rel>\|<dst>` rows are adopted in place). Deterministic entity keys. A rule is merged only into a rule with the identical normalised text (case, whitespace and apostrophes aside); similar rules (cosine `0.78` and above) are kept apart and listed in the verdict's `nearMatches` for the caller to judge. Rules never merge by merge key. `resolveEntity` also consults a second, additive `kg:names` index keyed by [`mergeKey`](packages/@monomind/cli/src/memory/entity-name-key.ts) — a coarser, case/separator/plain-plural-insensitive fold (e.g. `Node.js` and `nodejs` resolve to the same entity) that still stays exact on distinct symbols, acronyms and identifiers (`C` vs `C++`, `HTTPS` vs `HTTP`, `fetchUsers` vs `fetchUser`); a merge-key hit is only ever a candidate fed into the same `(type, name)` resolution rules, never an automatic cross-type merge. Populated only by explicit ingestion — see [The two graphs](#the-two-graphs). |

---

## 3. Retrieval & Hybrid Search Architecture

Within one memory-store surface, search fuses vector and keyword results into one ranking ([`memory-bridge-search.ts → bridgeSearchEntries`](packages/@monomind/cli/src/memory/memory-bridge-search.ts#bridgeSearchEntries), [`memory-bridge-fusion.ts → fuseHits`](packages/@monomind/cli/src/memory/memory-bridge-fusion.ts#fuseHits)). `knowledge_search` and `monomind doc search` then fuse the per-surface result lists with Reciprocal Rank Fusion (RRF); `monomind memory search` searches one surface and does no RRF.

**Keyword score.** The query is split into whole words with stop words removed, and an entry's score is the IDF-weighted share of those words it contains, from 0 to 1 ([`memory-bridge-keyword.ts → keywordMatches`](packages/@monomind/cli/src/memory/memory-bridge-keyword.ts#keywordMatches)). A word the store has never seen weighs the most. A knowledge-graph node search (`kg:nodes`) weighs words by that namespace alone, because the graph's edges and name index repeat every entity name. The score is not relative to the other results, so the best match of a query nothing answers still scores low. Matching runs in SQLite FTS5 (stemmed whole words; `auth` does not match `authentication`). Without FTS5 the rows are scanned with light stemming, and up to 1,500 of them are ordered by Okapi BM25 where coverage ties (`MONOMIND_BM25=0` turns that off).

**Ranking.** Each hit's rank is `0.6 × vector score + 0.4 × keyword coverage`. A hit the vector search did not return (no vector, or under the floor) counts a vector score of 0.5, so it needs clearly better word evidence than an embedded hit to rank above it. Project and global documents are merged by the same rank, with a small boost for the project. One slot of the page is kept for an entry whose key is exactly the query.

**`minScore` per method.** Each result names its `method`; its `score` (`similarity` for documents) means what that method measures. Without a `minScore` (or `threshold`), the defaults below apply; a value you pass applies to both methods as is.

| `method` | `score` | Default floor |
|---|---|---|
| `semantic` | cosine similarity | 0.3. A document chunk that shares almost none of the query's words (coverage under 0.2) needs 0.55 |
| `hybrid` (vector and keyword) | cosine similarity | as `semantic`; it also reached the keyword floor |
| `keyword` | query coverage | 0.3 |

The 0.55 floor is calibrated for the default embedding model, which scores unrelated English text up to about 0.52. A question that nothing answers returns no documents.

```
┌─────────────────────────────────────────────────────────────────────────────┐
│                     KNOWLEDGE SEARCH PIPELINE (knowledge_search)            │
│                                                                             │
│                        Query Input: "auth token"                            │
│                                     │                                       │
│                                     ▼                                       │
│                        Query Router & Surface Rules                         │
│                        Negation Gate & 2x Confidence Gate                   │
│                                     │                                       │
│        ┌──────────────────┬─────────┴────────┬──────────────────┐           │
│        ▼                  ▼                  ▼                  ▼           │
│      chunks             rules             memory               kg           │
│  knowledge:<scope>   rules namespace  patterns namespace  memory graph      │
│        └──────────────────┴─────────┬────────┴──────────────────┘           │
│   chunks/rules/memory: dense hits (Alibaba-NLP/gte-modernbert-base 768d,    │
│   ONNX; brute-force cosine, HNSW above MONOMIND_HNSW_THRESHOLD) fused with  │
│   keyword hits (SQLite FTS5; rank = 0.6 cosine + 0.4 query coverage)        │
│                                     ▼                                       │
│                       Reciprocal Rank Fusion (RRF) across surfaces          │
│         Score(d) = Σ [ 1 / (rrf_k + rank + 1) ] * (0.75 + 0.5 * importance) │
│                       Adaptive rrf_k ∈ [30, 60]                             │
└─────────────────────────────────────────────────────────────────────────────┘
```

### 1. Dense Embeddings
- **Model:** `Alibaba-NLP/gte-modernbert-base` (768 dimensions, q8 quantized, about 154 MB) by default ([`memory-bridge-core.ts → BRIDGE_EMBEDDING_MODEL`](packages/@monomind/cli/src/memory/memory-bridge-core.ts#BRIDGE_EMBEDDING_MODEL)); set `MONOMIND_EMBEDDING_TIER=fast` to use `Snowflake/snowflake-arctic-embed-xs` (384 dimensions) instead: about a sixth of the time per passage, but clearly worse when the question and the document are in different languages. Vectors of the two models cannot be compared, so after a change of tier (or an upgrade from 2.33.2 to 2.34.0, which defaulted to the smaller model) run `monomind memory backfill` to embed existing entries again; until then they match by keyword.
- **Engine:** `@huggingface/transformers` ONNX feature extraction ([`memory-bridge-backend.ts → loadEmbedder`](packages/@monomind/cli/src/memory/memory-bridge-backend.ts#loadEmbedder); `embedding-operations.ts` serves the legacy `.swarm/memory.db` path). The runtime (about 500 MB with onnxruntime) is not installed with monomind: the first command that embeds installs it into `~/.monomind/deps` with a download notice, and `MONOMIND_NO_AUTO_INSTALL=1` refuses the install and prints the command. `monomind init` and its subcommands are the exception: they install it only with `--with-embeddings` or a yes at the download prompt ([`withoutRuntimeInstall`](packages/@monomind/cli/src/utils/transformers-loader.ts#withoutRuntimeInstall)). The model weights are fetched the same way on first use, outside setup, CI and org runs, or ahead of time by `monomind download-embeddings`, `monomind init --with-embeddings` or `monomind doc eval --provision-model` ([`downloadEmbeddingModel`](packages/@monomind/cli/src/memory/memory-bridge-backend.ts#downloadEmbeddingModel)) and cached under `~/.monomind/models`.
- **Reranker:** the cross-encoder `cross-encoder/ettin-reranker-32m-v1` (about 132 MB) reorders the head of the ranked results. The same three commands fetch it and verify it by loading it ([`downloadReranker`](packages/@monomind/cli/src/routing/reranker-download.ts#downloadReranker)); search loads it from disk only, after the first search of a process that has more than one result, so a one-off command does not rerank. A reranked result is ordered by, and reports, the reranker's score instead of the similarity. Prompt injection does not rerank: the warm `/api/knowledge/search` route the prompt hook calls skips the cross-encoder unless a request sets `rerank: true` without a `deadlineMs`, as the dashboard's search box does, so the hook's scores, relevance floor and wait are the same with or without it. Without its files search is not reranked (`monomind doctor -c reranker`), and `MONOMIND_RERANKER=0` switches it off. Without the runtime or the weights, ingest stores no vectors (`doc ingest` and `knowledge_ingest` say how many chunks) and search uses keyword matching, which `doc search`, `knowledge_search` and the injected excerpt banner report with the reason. A model directory without the weights and tokenizer files counts as not downloaded.
- **Filling gaps:** `monomind memory backfill` gives every entry that should have a vector one from the current model, in the project, global, profile and org stores (`--store` picks one, `--dry-run` only reports). It is safe to repeat and to interrupt. Reference and ledger namespaces (`kg:edges`, `kg:names`, `kg:adj`, `kg:origin-idx`, `kg:index-status`, `sessions`, `feedback`, `causal`) and superseded document chunks are left without vectors on purpose. Re-ingesting an unchanged document also embeds its chunks that have none. `monomind doctor -c embeddings` shows coverage per store and warns below 90% (skipped by `--read-only`, because opening a store writes to it); `memory stats` shows the same counts.
- **What is stored:** each vector records the model id and dimension that produced it (`memory_embeddings.model`, `dimensions`). The columns are added by the first vector written, so older releases keep opening the store; vectors they write, and earlier ones, have no model recorded.
- **Org runs:** `org run` and `org serve` never load ONNX themselves, because a native crash there would end the run. They embed in a child process ([`embed-child-client.ts → childEmbedder`](packages/@monomind/cli/src/memory/embed-child-client.ts#childEmbedder)); if it fails, the entry is stored without a vector and search falls back to keywords until `memory backfill` or a later success. `org_recall` states which method searched. `MONOMIND_NO_LOCAL_EMBEDDINGS=1` turns embedding off, child included.
- **CPU use:** the embedding model and the reranker use at most four threads, since one per core costs many times the CPU on a busy machine for no gain. `MONOMIND_ONNX_THREADS` sets the number; `0` leaves it to ONNX Runtime ([`onnx-threads.ts → onnxThreadOptions`](packages/@monomind/cli/src/utils/onnx-threads.ts#onnxThreadOptions)). `doc ingest --threads <n>` sets it for one run; a folder run reports its progress on stderr, except with `--json` or `--quiet`.
- **HNSW (size-gated):** semantic search goes through `SqlBackend.search()` in `@monoes/memory` ([`memory-read.ts → searchEntries`](packages/@monomind/cli/src/memory/memory-read.ts#searchEntries) → `bridgeSearchEntries`). Below `MONOMIND_HNSW_THRESHOLD` (default 100,000 active embedded entries) it uses brute-force cosine; above it, an HNSW ANN index is built once, reused until the entry set changes, and cached next to the SQLite file ([`sql-backend.ts`](packages/@monomind/memory/src/sql-backend.ts)). `memory search --build-hnsw` forces an early build. The old standalone pure-JS HNSW layer in `hnsw-operations.ts` was removed.

### 2. Lexical Okapi BM25
- **Parameters:** `BM25_K1 = 1.2`, `BM25_B = 0.75` ([`bm25-index.ts → BM25_K1`](packages/@monomind/cli/src/memory/bm25-index.ts#BM25_K1)).
- **Tokenizer:** Shared `contentTokens` ([`text-tokens.ts → contentTokens`](packages/@monomind/cli/src/memory/text-tokens.ts#contentTokens)) ensuring exact evaluation harness parity.
- **Scaling Thresholds:** Live chunk warning at 50,000 chunks; index review threshold at 1,000,000 chunks ([`bm25-index.ts → LIVE_CHUNK_WARN_THRESHOLD`](packages/@monomind/cli/src/memory/bm25-index.ts#LIVE_CHUNK_WARN_THRESHOLD)).

### 3. Query Router & Surface Fusion
- **Surface Routing:** Evaluates rules across `chunks` (prior=0.5), `kg` (wt=2), `rules` (wt=2), `memory` (wt=2) ([`query-router.ts → routeQuery`](packages/@monomind/cli/src/memory/query-router.ts#routeQuery)).
- **Gates:** 20-character negation pre-match window skips negated query terms ([`query-router.ts → NEGATION_RE`](packages/@monomind/cli/src/memory/query-router.ts#NEGATION_RE)). Top routing surface must score ≥ 2× runner-up; otherwise the query goes to `chunks` plus every surface that scored above zero ([`knowledge-tools.ts → knowledgeSearch`](packages/@monomind/cli/src/mcp-tools/knowledge-tools.ts#knowledgeSearch)).
- **Telemetry:** Override telemetry is logged to `.monomind/metrics/route-overrides.json`.

### 4. Age: Ranking Decay, Opt-in Cut, Consolidation

Age orders memory-store search results; by default it never hides one. An entry's age is the time since it was last **updated or used** ([`memory-bridge-age.ts → lastUsedAt`](packages/@monomind/cli/src/memory/memory-bridge-age.ts#lastUsedAt)): storing it again, a recorded recall and a feedback rating each reset it.

- **Decay:** results are ordered by `score × (0.8 + 0.2 × 0.5^(age / half-life))` ([`memory-bridge-age.ts → rankByAge`](packages/@monomind/cli/src/memory/memory-bridge-age.ts#rankByAge)), so age costs at most 20%. The reported `score` is not changed, so score thresholds never turn the decay into a filter. It applies to semantic and keyword results alike, after reranking, within the candidates the search retrieved; keyword-only additions to a semantic result are ordered among themselves. `knowledge:*`, `org:*`, `agent:*`, `kg:*` and `rules` do not decay.
- **Hard cut (opt-in):** a namespace listed under `staleDays` drops results not updated or used for that many days, in both search paths ([`memory-bridge-age.ts → dropPastCutoff`](packages/@monomind/cli/src/memory/memory-bridge-age.ts#dropPastCutoff)). Namespaces are matched exactly. The entries stay stored.

Both are set in `.monomind/automem-config.json`, read from the working directory:

```json
{
  "scaffold": {
    "decayHalfLifeDays": 30,
    "staleDays": { "scratch": 14 }
  }
}
```

| Key (under `scaffold`) | Default | Meaning |
|---|---|---|
| `decayHalfLifeDays` | `30` | Half-life of the ranking decay; `0` turns it off |
| `staleDays` | `{}` | Namespace → days before a result is dropped. A single number (the former global cut, which defaulted to 7) is ignored |

**Consolidation** (`memory_consolidate`, [`memory-bridge.ts → bridgeConsolidate`](packages/@monomind/cli/src/memory/memory-bridge.ts#bridgeConsolidate)) deletes an entry only when all of these hold: it was not updated or used for `minAge` (default 7 days), it was rated unhelpful (`feedback_weight` below `0.5`), its `frequency_weight` is below 3, and its access count is 0. An entry nobody rated is never deleted, however old, because usage often goes unrecorded. `knowledge:*`, `org:*`, `agent:*`, `kg:*`, `rules` and `feedback` are never collected. `staleDays` does not delete anything.

---

### 5. Usage records

`knowledge_search`, `doc search`, `memory search` and the dashboard's `/api/knowledge/search` each count the search per surface and method, with whether it found nothing, in the project store ([`sql-backend-usage.ts`](packages/@monomind/memory/src/sql-backend-usage.ts)). `memory stats` shows the totals, the zero-hit rate and the method mix. No query text is stored.

Each entry a search returns has its access count and last-used time updated in the store that holds it (`memory_pattern-search`, hierarchical recall and the dashboard also raise `frequency_weight`; the other three leave ranking weights alone). An access counts as use: it restarts the age decay and cut, and consolidation keeps an entry that has been returned at least once.

---

## 4. Open Knowledge Format (OKF) & 20 MCP Tools

### OKF Transfer Engine
MonoMind supports export/import of memory entries and knowledge documents using the Open Knowledge Format (OKF):
- **Document OKF:** [`document-pipeline.ts → exportToOKF`](packages/@monomind/cli/src/knowledge/document-pipeline.ts#exportToOKF) exports/imports documents as an OKF 0.3 bundle ([what it writes and reads](../commands/memory.md#okf-transfer-format)).
- **Memory OKF:** [`memory-transfer.ts → exportCommand`](packages/@monomind/cli/src/commands/memory-transfer.ts#exportCommand) transfers memory key-values across filesystem boundaries (`monomind memory export --format okf`).

### 20 MCP Memory Tools (`packages/@monomind/cli/src/mcp-tools/memory-tools.ts`)

| Category | Tools | Description |
|---|---|---|
| **System & Health** | `memory_health`, `memory_controllers` | Subsystem status, table counts, controller listings |
| **Pattern & Learning** | `memory_pattern-store`, `memory_pattern-search`, `memory_feedback`, `memory_consolidate` | Stores and searches routing patterns, EWMA feedback updates, garbage collection of entries rated unhelpful ([age and consolidation](#4-age-ranking-decay-opt-in-cut-consolidation)) |
| **Knowledge Graph** | `memory_causal-edge`, `memory_kg_ingest`, `memory_kg_search`, `memory_kg_rollback`, `memory_kg_consolidate`, `memory_kg_stats` | Triplet ingest, edge creation, neighborhood search, extraction rollback, distilled rule ingest |
| **Routing & Context** | `memory_route`, `memory_semantic-route`, `memory_context-synthesize` | Agent routing from past routing patterns, embedding-based route selection, a context block that concatenates the top matching memories (no summarization) |
| **Sessions & Trees** | `memory_session-start`, `memory_session-end`, `memory_hierarchical-store`, `memory_hierarchical-recall`, `memory_batch` | Agent session tracking, tree-structured storage/recall, batch operations |
| **Core Memory** | `memory_core_patch` | Read or patch the portable cross-host 2 KB project core-memory block (`.monomind/memory/core.md`, injected at `SessionStart`; modes `read`, `patch`, `replace`, `append`, `clear` with `expected_hash` concurrency check) |

---

## 5. CLI Memory Commands

```bash
monomind memory init                             # create the legacy fallback database .swarm/memory.db (schema v3.0.0); the bridge store needs no init
monomind memory store -k <key> --value <val>     # store entry (--namespace, --tags, --ttl, --vector, --upsert)
monomind memory edit -k <key> --value <val>      # update memory entry
monomind memory retrieve -k <key>                # retrieve entry by key
monomind memory search -q "query"                # semantic and keyword results fused (FTS5)
monomind memory list                             # list entries (--namespace, --limit)
monomind memory delete -k <key>                  # delete entry
monomind memory stats                            # view table counts, vector status and search usage
monomind memory cleanup                          # list rows left by tests (--apply deletes them)
monomind memory export --format okf -o <dir>     # export to OKF Markdown bundle
monomind memory import -i <dir>                 # import from OKF Markdown bundle
```

A store never overwrites by accident and is never dropped because it resembles another one. `memory store` on a key that exists fails unless it passes `--upsert` (an expired entry no longer holds its key); a new key is always written. Patterns (`memory_pattern-store`) and org memories (`org_remember`) get a key derived from their text: only the identical text (ignoring whitespace, and per task type for patterns) is not stored again, and the result then says so and returns the surviving text.

---

## 3. Monograph (Code Knowledge Graph)

**Engine package:** `packages/@monomind/monograph/` (published as `@monoes/monograph`; version in its `package.json`) — the lower-level parse/storage/query engine: tree-sitter grammars plus a regex fallback tier (see `packages/@monomind/monograph/README.md#supported-languages--parsers` for the authoritative language/grammar count), `better-sqlite3` storage, `graphology` for graph algorithms.  
**MCP tool layer:** registration and gating for all 20+27 tools actually lives in the CLI package under `packages/@monomind/cli/src/mcp-tools/monograph/` (gating in `index.ts`; `monograph-tools.ts` is only a re-export shim), **not** inside `packages/@monomind/monograph/` itself — the CLI wraps the engine and exposes it over MCP, same split pattern as the memory subsystem's `memory-bridge.ts`.  
**Database:** `.monomind/monograph.db` (SQLite)  
**Tools:** 8 MCP tools listed by default (`mcp__monomind__monograph_*`: `monograph_build`, `monograph_query`, `monograph_suggest`, `monograph_brief`, `monograph_impact`, `monograph_context`, `monograph_neighbors`, `monograph_detect_changes`); 12 more run with `monomind mcp exec -t <tool>`; all 47, 27 advanced ones included, are listed when `MONOGRAPH_MCP_ADVANCED=1` is set

### What It Is

A static analysis engine that builds a dependency graph of the entire codebase. Nodes = files/symbols, edges = imports/exports/calls. Enables blast-radius analysis, architectural hotspot detection, and semantic code search.

### Building the Graph

```bash
# Code-only (fast, recommended for most tasks)
monomind monograph build --code-only

# Full build with LLM semantic extraction
monomind monograph build --llm

# Incremental watch mode
monomind monograph watch
```

If the OS refuses `fs.watch` (EMFILE, or a sandbox that denies it), `monograph watch` prints a warning that names the cause and falls back to polling instead of exiting.

### MCP Tools Quick Reference

| Tool | When to use |
|---|---|
| `monograph_brief` | **Start a multi-file task** — one call from the task text to entry points (callers, callees, tests), docs and blast radius |
| `monograph_suggest` | **Start every task** — returns files + relationships for your task description |
| `monograph_query` | Primary lookup — BM25 keyword search returning file + line number |
| `monograph_god_nodes` | Find high-centrality internal files (architectural hotspots) |
| `monograph_impact` | **Before changing anything** — blast radius: all upstream/downstream dependents |
| `monograph_context` | 360° view of a file: who imports it, what it imports |
| `monograph_neighbors` | Direct inbound/outbound edges of a node |
| `monograph_dead_code` | Dead exported functions, orphan files, stale dist artifacts |
| `monograph_detect_changes` | **After editing** — changes since the default branch: touched symbols, callers and tests to run |
| `monograph_health` | Index freshness state (fresh / stale / building / partial / unknown) with the evidence: indexed revision, dirty worktree, parser warnings |
| `monograph_stats` | Node/edge counts |
| `monograph_build` | Trigger graph build |

**Staleness mechanics:** `monograph_health`/`monograph_staleness` compare the index's recorded `index_meta.last_commit_hash` with HEAD (commit equality, so checking out an older commit counts). Every index-reading tool appends one `Index not fresh` line naming the indexed commit, how many files differ from what was indexed and the last refresh error (`.monomind/graph/rebuild-status.json`), and starts a background rebuild when the commits differ (not from a worktree that reads the main checkout's index; `monograph_suggest` with `checkStaleness: false` opts out). Useful for debugging "why is monograph returning stale results" — check `monograph_health` first before assuming a bug.

**Advanced tools** (set `MONOGRAPH_MCP_ADVANCED=1` or `MONOMIND_MCP_FULL=1` to expose over MCP): `monograph_cypher`, `monograph_shortest_path`, `monograph_community`, `monograph_surprises`, `monograph_shape_check`, `monograph_rename`, `monograph_tool_map`, `monograph_serve`, `monograph_visualize`, `monograph_snapshot`, `monograph_diff`, `monograph_report`, `monograph_export`, wiki/skill generation, and the multi-repo group tools. `monograph_serve` returns a tokenized localhost URL (opening it in a browser sets an `HttpOnly`, `SameSite=Strict` cookie and redirects to the clean URL; API clients send `Authorization: Bearer`), and its `POST /api/analyze` endpoint accepts only the served repository root or a subdirectory inside it.

### Additional Capabilities

- **Complexity metrics:** cyclomatic complexity, CRAP score, maintainability index per file
- **Clone detection:** near-duplicate code blocks
- **Health scoring:** A–F letter grade with badge export
- **CODEOWNERS:** GitHub/GitLab ownership analytics, bus factor
- **Coverage gaps:** untested exported functions
- **LSP server:** publishes diagnostics over Language Server Protocol
- **CI templates:** emits workflow YAML for GitHub Actions / CircleCI / GitLab CI
- **Export formats:** JSON, SVG, GraphML, Cypher, HTML, Markdown, SARIF, CodeClimate

---

## 4. Second Brain — Document Index

The Second Brain **document index** turns your project's documents into searchable excerpts. During `monomind init`, the directory scanner detects document files and auto-ingests them — extracted, chunked, hashed for dedup, and stored for retrieval.

Ingestion produces **chunks and document metadata only**. It does not extract entities or relationships, and it does not write to the memory knowledge graph: `document-pipeline.ts` never calls `kgIngest`. Getting a document's claims into the graph is a separate, explicit step — see [The two graphs](#the-two-graphs) below.

**Chunks:** `memory_entries` rows keyed `doc:<content-hash>:<chunk-index>` in namespace `knowledge:<scope>` (default scope `shared`), inside the project memory store ([`document-ingest.ts → ingestDocument`](packages/@monomind/cli/src/knowledge/document-ingest.ts#ingestDocument)). The store's on-disk location is **not** `.monomind/memory/` — see [Storage layout](#5-cross-session-persistence).
**Document metadata:** `<project>/.monomind/knowledge/doc-metadata.jsonl` ([`document-index.ts → metadataPath`](packages/@monomind/cli/src/knowledge/document-index.ts#metadataPath)).
**Global brain:** scope `global` routes to `~/.monomind/global-brain`, persisting documents across projects.

**Versions:** a re-ingest of a changed document deletes the chunks of the version it replaced, unless another live document in the same scope still uses them. `MONOMIND_DOC_KEEP_VERSIONS=<n>` keeps the newest `n` replaced versions per document (default 0); `knowledge_search` returns them only with `includeSuperseded`. The metadata log keeps a bounded version history either way: reads never change it, and a write compacts it, under a lock, once it passes 1 MiB and most of its lines are dead.

**Cleanup:** `monomind doc gc` reports what a store no longer needs, and `monomind doc gc --apply` deletes it and shrinks the database: superseded chunks (including those of removed documents), orphan full-text, vector and tag rows, and an `hnsw-index.json` cache that search does not use. `--global` and `--scope profile:<id>` pick another store. It deletes no chunk without a readable metadata log, and keeps chunks another knowledge base may own and uncommitted ones written within the last hour.

Once per knowledge base, `doc gc --apply` also forgets the documents that sit in a dot directory under it (`.agents/`, `.gemini/`, `.kimi-code/` and the like; `.monodesign/` and captured pages are kept). It lists them on a dry run, archives their records under `.monomind/knowledge/archive/`, leaves the files alone and deletes their rows on the next run.

**What a sweep takes:** directory ingest and the automatic re-ingest skip dot directories, dependency and build directories, the generated `GRAPH_REPORT.md`, files git ignores and files matched by a `.monomindignore`. Naming a directory is an explicit request: the `.gitignore` patterns that exclude it, a directory above it, or its whole contents (`docs/*`) do not apply to it, so `doc ingest docs` reads a local-only `docs/`; patterns that only match some files below it still apply. A sweep of the project root, and the dashboard watcher with it, leave such a directory out. That file uses `.gitignore` syntax, may sit in any directory, and a `!` pattern in it re-includes a gitignored file, for example `!docs/**`. `.monomindignore` also applies to a file ingested by name; `.gitignore` does not.

**Automatic runs and named paths:** `doc ingest`, `knowledge_ingest` and `doc import` record the paths you name in `.monomind/knowledge/named-paths.jsonl`. Runs nobody asked for (the session-start re-ingest and the documents `init` seeds in `docs/` and the top-level files) leave out what git ignores, including a gitignored `docs/`, unless you named that file, or a directory above it whose exclusion is what ignores it, or a `!` pattern in `.monomindignore` re-includes it. A `monomind doc ingest` started with all of its input and output discarded, as the session-start hooks of earlier releases start it, counts as automatic (not on Windows).

**Documents that become excluded:** a directory ingest also forgets the indexed documents under that directory that an ignore rule now leaves out, whether the rule is new or an earlier release indexed them without it: records are archived under `.monomind/knowledge/archive/` and the files stay. It keeps what you named (`.monomindignore` excepted; under a named directory, narrower rules still apply), and a sweep of a parent directory refreshes those without adding new files there. An automatic run does the same for the top-level files, `docs/` and `doc/`. `monomind doc reconcile` lists excluded documents and `--apply` forgets them; `monomind doc gc` lists them and leaves them. Ingesting the file or its directory by name brings one back. Git's rules are not applied to captured pages, and `--global` or profile reconcile and gc judge only `.monomindignore`.

**Pairing:** the prompt hook sends a prompt only to a dashboard paired with the project: the project holds its token (`.monomind/dashboard-token`, written by `monomind ui` there or copied by `control-start.cjs`), and before anything is sent the server proves, to a random challenge, that it holds that token and your dashboard identity key (`~/.monomind/dashboard-auth/identity-key`). A project with no token contacts nothing; a server that cannot prove both gets neither the prompt nor the token. In both cases the metrics line says `unpaired` or `unverified` and injection falls back as below. The proof covers one connection, and the prompt goes over that one only. The other dashboard senders (hooks, CLI commands, org event forwarding) apply the same check ([`dashboard-link.cjs`](.claude/helpers/utils/dashboard-link.cjs)). A dashboard started by an earlier release cannot answer the challenge: restart it.

**Keyword fallback:** when no paired dashboard answers, injection matches keywords in `CLAUDE.md`, `CLAUDE.local.md`, `docs/todo.md`, the top-level `README.md`, `CONTRIBUTING.md` and `CHANGELOG.md`, and the files directly in `docs/` and `doc/`. A `.monomindignore` pattern removes any of them, and session start says so when it removes an instruction file. Git's rules apply as for an automatic run, except to `CLAUDE.md` and `CLAUDE.local.md`, which are used even when gitignored. A new `.monomindignore` rule applies to the next prompt; a new `.gitignore` rule at the next session start.

**Deleted files:** a directory ingest forgets the documents under that directory whose file is gone, archiving their records first (their rows stay until `doc gc --apply`). It keeps them when the directory is completely empty, as an unmounted volume is. Session start reports indexed documents that are no longer on disk; `monomind doc reconcile --apply` forgets them, and the session-start re-ingest forgets those among the top-level files, `docs/` and `doc/`.

**When session start re-ingests:** at most every 30 minutes, when an indexed top-level, `docs/` or `doc/` file is gone, renamed, resized or newer than the index, when a file of any type ingest reads is new or newer there, when an ignore file at the top level or directly in `docs/` or `doc/` changed, or when an indexed file there is now excluded. The check looks at no more than 2000 files for about a second, and a file copied in with an old modification time is picked up by the next run something else starts.

**Emptied and unreadable files:** when an indexed file is left with no text (empty, blank, or a document format with nothing in it), ingest archives its record and the old text leaves search. When a file cannot be read (permissions, a corrupt or oversized file, a missing extractor, an unreadable directory), its record and last indexed text stay: `.monomind/knowledge/unreadable.json` lists it, search results from it start with `[stale: ...]`, `doc reconcile` names it, and the next ingest that reads it clears the mark. `doc ingest` names every file it skips and why.

**Citations:** identical files share chunks. A search returns each text once and cites a file that is still indexed.

**Query-time metadata filters:** `knowledge_search` accepts `paths` (an allow-list of path prefixes) and `tags` (an allow-list of capture tags), and CLI `monomind doc search` and `monomind doc list` accept repeatable `--path <prefix>` alongside `--tag` and the other library facets. Filters fail closed: an empty array allows nothing, non-array or non-string items are refused, documents without a recorded path or tag are excluded, and path prefixes match on whole path segments after normalising `.`, `..`, trailing separators and symlinks (relative prefixes resolve against the project root). Filtering narrows the allowed hashes inside both vector and keyword candidate selection (including superseded versions when `includeSuperseded` is set), duplicate content shared across an allowed and a forbidden path cites only the allowed path (identical files still share one stored chunk, so a query can match on another copy's file name, although that name is never shown), and when a filter is set the other surfaces (`kg`, `rules`, `memory`) return nothing and are reported as unsupported because they carry no document path or tags. **Trust boundary:** the filter is applied by whoever calls it — Monomind itself has no user accounts, so an untrusted caller must not choose its own filter.

**Removal:** `monomind doc remove <path>` and `knowledge_remove` drop the index record and delete the document's chunks (every stored version) and highlight notes, unless another indexed document still uses that content. `--purge` (`purge: true`) also merges the full-text index, rewrites the database, empties its write-ahead log and drops the ANN cache, so nothing of the deleted rows stays in the store's files; it reports an error if another process keeps the database busy. `includeSuperseded` returns earlier versions of indexed documents only. `doc reconcile --apply` drops index records and leaves the chunks for `doc gc`. Over MCP the path rule depends on the store: `knowledge_remove` with `global: true` accepts exactly the path of a document the global brain has indexed, wherever it lives, and `knowledge_ingest` with `scope: "global"` accepts files in the working directory or in the global brain directory (`~/.monomind/global-brain`) outside its `.monomind`, `profiles` and dot-named folders; the project store accepts files in the working directory only. Ingest resolves symlinks and refuses missing paths, dangling links and `..`. Over MCP, `purge` with `global: true` is refused; use `monomind doc remove --global --purge`. Over the HTTP/WebSocket MCP transport, `knowledge_remove` with `purge: true` requires a second identical call carrying the one-time `confirm` code returned by the first call (valid for five minutes and bound to the document, scope, and project); stdio uses MCP elicitation.

### The two graphs

The two graphs that matter operationally are the **Monograph code graph** and the **memory knowledge graph**. The Second Brain document index is not a third one — it holds chunks, not entities and edges.

|  | Monograph code graph | Memory knowledge graph |
|---|---|---|
| **What it holds** | Parsed repository structure — files, functions, classes, and their import/call/dependency edges. Monograph can also index repository documentation. | Entities, relations, and distilled rules that something asserted. Entries may well describe code elements — [`heuristicExtract`](#heuristic-extraction) types the code identifiers it finds `CodeElement` ([`memory-kg-extract.ts → heuristicExtract`](packages/@monomind/cli/src/memory/memory-kg-extract.ts#heuristicExtract)). |
| **How it gets there** | `monomind monograph build` parses the repository | Explicit ingestion only: `memory_kg_ingest`, `memory_causal-edge`, and org runs via `org_learn` or its run-summary heuristic fallback ([`org-memory.ts → learnOrgKnowledge`](packages/@monomind/cli/src/orgrt/org-memory.ts#learnOrgKnowledge), [`storeRunMemory`](packages/@monomind/cli/src/orgrt/org-memory.ts#storeRunMemory)) |
| **Producer** | tree-sitter grammars plus a regex fallback tier (see the monograph README for the grammar count) | Whatever the caller supplies: LLM-extracted triples, or `rawText` run through the built-in regex `heuristicExtract` |
| **Storage** | `.monomind/monograph.db` (SQLite, nodes + edges) | `kg:nodes`, `kg:edges`, `rules` namespaces in a memory store — the project store by default; org runs use the org store, under namespaces suffixed `:org:<name>` |
| **Query tools** | `monograph_query`, `monograph_suggest`, `monograph_impact` | `memory_kg_search`, `memory_kg_stats`; also fused into `knowledge_search` when the router selects the `kg` surface |
| **Rebuild / undo** | Rebuild from source at any time — the repository is the truth | No rebuild: claims accumulate. `memory_kg_rollback` withdraws one `originRef` from every element's origin list and deletes an element only once no origin remains ([`memory-kg-rollback.ts → kgRollback`](packages/@monomind/cli/src/memory/memory-kg-rollback.ts#kgRollback)) — which is why every ingest requires an `originRef` |
| **Best for** | "What depends on X?", blast radius, dead code | "What did we conclude about auth?", durable rules and decisions carried across sessions and runs |

The boundary is **how knowledge is obtained, validated, owned, and queried** — not "code files versus other files". Monograph derives facts from source it can re-parse; the memory knowledge graph accumulates remembered claims whose only guarantee is their provenance ref. Treat graph triplets as *asserted*, not verified.

### The memory graph index

Without an index, `memory_kg_search` reads every edge of a graph, up to 50,000, after which it reports the answer as truncated. A derived index of each entity's edges avoids that ([`memory-kg-rebuild.ts → kgRebuildIndex`](packages/@monomind/cli/src/memory/memory-kg-rebuild.ts#kgRebuildIndex)). `monomind doctor -c kg-index` reports each graph (project and orgs): edges, index state, and edges whose endpoints are gone. It warns from 10,000 edges without an index, or when an index is unfinished or failed, and `--fix` builds it. A built index is kept up to date by ingest and rollback. A graph with an entity on more than 2,000 edges, or one `originRef` behind more than 5,000 entries, cannot be indexed: the build fails, names it, and search keeps scanning. Dangling edges are only reported.

### Facts that change

A graph fact (an edge) that stops holding is **closed, not deleted**: it gets `valid_to` and, when something replaced it, `superseded_by`, and every read leaves it out ([`memory-kg-supersede.ts → applySupersession`](packages/@monomind/cli/src/memory/memory-kg-supersede.ts#applySupersession)).

- **Single-valued relations.** Relations keep every value unless an `asserted` edge declares `singleValued: true`. Its slot is the source entity, the relation and an optional `qualifier`. From then on a new asserted target closes the other facts in that slot.
- **Explicit closure.** `memory_kg_ingest` takes `supersedes` on an edge, and a top-level `invalidate` list, each naming facts by `source`, `relation` and `target`.
- **Only asserted claims close facts.** `heuristic` claims and the consolidation worker's `consolidated` text never close or reopen a fact, and never replace an asserted description.
- **Ambiguity is reported, not settled.** Two asserted targets in one call, or an inferred value against a recorded one, flag the new edge `conflict` and list it in the result's `contested`. Two wordings of the same fact are not a conflict.
- **History and undo.** `memory_kg_search` takes `includeHistory` and `asOf`; `knowledge_search` shows closed facts with `includeSuperseded`; `memory retrieve`, `search`, `list`, `export` and `org memory search` take `--include-history`. Rolling back the closing origin (`memory_kg_rollback`) reopens what it closed.

Node descriptions and rules are not closed by any of this; a description is still the latest asserted claim.

### Facts that cite documents

An edge of `memory_kg_ingest` takes `chunkIds`: the document chunks the fact was read from, as the excerpt ids `knowledge_search` returns or as chunk keys (`doc:<hash>:<n>`), at most eight. The asserted claim keeps them, and so do the claims on the edge's two entities; ids that name no document chunk are listed in `chunkIdsUnresolved`. `memory_kg_search` returns `chunkIds` only on an asserted fact that holds and is not disputed ([`memory-kg-chunks.ts → factChunkIds`](packages/@monomind/cli/src/memory/memory-kg-chunks.ts#factChunkIds)).

When `knowledge_search` or `doc search` searches the graph, those facts point at their evidence instead of competing with it ([`graph-source-fusion.ts → fuseWithLinks`](packages/@monomind/cli/src/memory/graph-source-fusion.ts#fuseWithLinks)):

- A cited excerpt carries the fact as a line in `relations`, apart from its text, and the fact is then not listed a second time.
- The search's own first documents keep their places, the first half of the page. Below them a cited excerpt ranks higher, and up to three cited chunks the search did not find join (`via: "knowledge-graph"`), only beside documents it did find, and not under a `minScore`.
- Facts one step beyond the results (about the other entity of a returned fact) are followed the same way, and appear only as `relations` lines ([`memory-kg-neighbours.ts → Neighbourhood`](packages/@monomind/cli/src/memory/memory-kg-neighbours.ts#Neighbourhood)).
- An answer shows at most 8 relation lines of 200 characters, 3 on one excerpt, and reports their size in `graphSources`.

A chunk key names one document version, so a changed, removed or excluded document drops its citations. Inferred, consolidated, disputed and closed facts are never followed, unverified session notes are not searched, and prompt injection does not use citations. Nothing cites chunks on its own: without `chunkIds` a search answers as before.

### Heuristic extraction

The fallback that runs without a model (`rawText`, and an org run whose coordinator never called `org_learn`) names two things only ([`memory-kg-extract.ts → heuristicExtract`](packages/@monomind/cli/src/memory/memory-kg-extract.ts#heuristicExtract)):

- **Code identifiers**: file names and paths, `snake_case`, `CONSTANT_CASE`, `camelCase`, `PascalCase` and `call()`; inside backticks also dotted, hyphenated and scoped names. A single plain word never counts.
- **Names already in that graph with an `asserted` claim**, matched as whole words. They get no type or description from the extraction, and a name two entities share is skipped.

Names in one sentence are linked by `mentioned_with`. No session node is created. All of it is stored as `heuristic`, which ranks below stated facts, closes nothing and is not offered in the extraction glossary. [`monomind memory kg-cleanup`](../commands/memory.md) rolls these claims back, reversibly.

**Rules** keep their text in the `rules` namespace; the graph node of a new rule is named `rule-<id>` and describes itself with the text. A graph search seeds from rule nodes only with `nodeSet: "rules"`; `org_recall` and `knowledge_search` read rules from their namespace.

**Relation names** are stored in `snake_case`, and strict synonyms under one name (`utilizes` as `uses`, `requires` as `depends_on`); the result lists each as `relationsMapped`. Inverses, negations and unlisted relations are kept as written, and facts recorded earlier keep their names ([`memory-kg-relations.ts → canonicalRelation`](packages/@monomind/cli/src/memory/memory-kg-relations.ts#canonicalRelation)).

### Session notes (unverified)

The Claude Code [`Stop` hook](hooks.md#stop--kg-distill) can ask a substantive session once to record what it learned. This is off by default; opt in with `MONOMIND_KG_NUDGE=1` (also `true`, `on`, `yes`) ([details](hooks.md#stop--kg-distill)). Those claims are unreviewed and a session reads content it did not write, so `memory_kg_ingest` keeps them out of the graph: an origin ref starting `session-distill:`, or naming a session the hook asked, is stored as `heuristic` claims in a separate store (`.monomind/data/kg-unverified`), and rules are refused ([`memory-kg-distill.ts → isSessionDistillOrigin`](packages/@monomind/cli/src/memory/memory-kg-distill.ts#isSessionDistillOrigin)). `knowledge_search`, `doc search`, prompt injection, org recall and a plain `memory_kg_search` do not read that store. `memory_kg_search` with `unverified: true` does, and `monomind mcp exec -t memory_kg_rollback -p '{"originRef":"session-distill:<session id>"}'` withdraws a session's notes. Nothing moves them into the graph, and a `supersedes` or `invalidate` sent on this channel closes nothing there. `monomind doctor -c kg` reports the graph's last-ingest age and share of heuristic nodes, and the size of this store.

### Two flows: indexing and extraction

Documents can feed either surface, but they are separate operations and only the first one happens automatically:

```
                    ┌─ ingest (automatic) ─▶ chunks + doc-metadata ─▶ knowledge search
                    │                        namespace knowledge:<scope>   (excerpt surface)
   Document ────────┤
                    │
                    └─ extraction (separate, explicit step)
                             you or an agent supply nodes/edges/rules
                             (or rawText for heuristic extraction)
                                      │
                                      ▼
                             memory_kg_ingest ──▶ memory knowledge graph
                                                  kg:nodes / kg:edges / rules
```

Consequences worth knowing:

- **Ingesting a document adds nothing to the graph.** `monomind doc ingest` and the init auto-ingest write chunks; entity counts stay at zero.
- **The graph fills up in projects with no documents at all.** Agents and org runs write to it regardless of whether Second Brain is active. `hooks_post-task` writes nothing to it; `monomind doctor -c kg --fix` removes the task/outcome entries earlier releases wrote (only what the `hooks-post-task` origins support).
- **`memory_kg_ingest` has no document reader.** To move a document's claims into the graph, read or search the document first and pass `nodes`/`edges`/`rules`, or pass the text as `rawText` — which falls back to regex `heuristicExtract`, noticeably lower quality than LLM extraction.
- **`knowledge_search` is a retrieval interface, not a store.** It always searches the `chunks` (documents) surface; its rule-based router adds the `kg`, `rules`, and `memory` surfaces the query points at (the `memory` surface searches only the `patterns` namespace), gives a confidently routed one more weight, and fuses them by reciprocal rank, with the added surfaces holding at most half of the results while documents can fill the rest ([`knowledge-tools.ts → knowledgeSearch`](packages/@monomind/cli/src/mcp-tools/knowledge-tools.ts#knowledgeSearch)). Passing `store: 'global'` searches the personal cross-project brain's documents only — the KG, rules, and pattern surfaces are project-scoped and are deliberately excluded. Ask for `surfaces` explicitly when you need a specific one.
- **Code questions are not routed to the memory graph.** Phrases like "what calls X" or "what imports X" used to score for the `kg` surface — the *memory* graph, not Monograph — so the answer came from what someone once asserted rather than from parsed code. They are now recognised as code questions ([`query-router.ts → CODE_QUERY_RE`](packages/@monomind/cli/src/memory/query-router.ts#CODE_QUERY_RE)) and `knowledge_search` reports the code graph as an `unsupported` surface, naming the `monograph_*` tools, instead of answering from remembered claims. Call `monograph_query` / `monograph_impact` directly for real dependencies.

### Supported Document Formats (19 extensions, plus saved web pages)

| Category | Extensions | Extractor |
|---|---|---|
| Microsoft Word | `.docx` `.doc` | mammoth (DOCX, cross-platform), textutil (`.doc` — **macOS only**; returns empty text on Linux/Windows) |
| Microsoft Excel | `.xlsx` `.xls` | SheetJS/`xlsx` (cross-platform) — all sheets extracted as tab-separated text |
| Microsoft PowerPoint | `.pptx` `.ppt` | ZIP+XML slide extraction via `fflate` (PPTX, cross-platform), textutil (`.ppt` — **macOS only**; returns empty text on Linux/Windows) |
| Google Docs / Sheets / Slides | `.docx` `.xlsx` `.pptx` | Google exports as Office formats — same extractors |
| OpenDocument | `.odt` `.ods` `.odp` | ZIP+XML via `fflate` / SheetJS (ODS) — cross-platform |
| PDF | `.pdf` | @firecrawl/pdf-inspector (Rust, markdown + tables) |
| Plain text | `.md` `.txt` `.rst` `.tex` `.csv` `.tsv` | Direct UTF-8 read |
| Rich Text | `.rtf` | Built-in RTF parser (no dependency) |
| eBook | `.epub` | ZIP+XHTML extraction via `fflate` (cross-platform) |
| Apple Pages | `.pages` | textutil — **macOS only**; returns empty text on Linux/Windows |

Legacy binary `.doc`/`.ppt` and `.pages` shell out to macOS's `textutil`, which has no cross-platform equivalent — on Linux/Windows those three extensions index with empty content rather than failing. `monomind doctor -c documents` reports this per-extractor, including whether `textutil` is actually available on the current machine.

### Pipeline

1. **SCAN** — Directory scanner classifies files by extension (19 document extensions; indexing also takes saved web pages: `.html`, `.htm`, `.xhtml`, `.mhtml`, `.mht`). If enough match, the "documents" capability activates.
2. **EXTRACT** — Format-specific text extraction: mammoth (DOCX), xlsx (spreadsheets), @firecrawl/pdf-inspector (PDF — native Rust, markdown with tables), ZIP+XML via `fflate` (PPTX/ODT/ODP/EPUB — pure JS, no system dependency), built-in RTF parser, textutil (legacy DOC/PPT/Pages — **macOS only**), or direct read (plain text/CSV).
3. **CHUNK** — Each document is chunked into 3200-char segments with 400-char overlap, respecting paragraph boundaries.
4. **INDEX** — SHA-256 content hashing for dedup. Chunks stored under `knowledge:<scope>` namespace. Metadata logged to `doc-metadata.jsonl`.
5. **QUERY** — Search via `knowledge_search` MCP tool or `monomind doc search` CLI.

### CLI

```bash
monomind doc ingest <path>    # Index documents from file or directory
monomind doc search -q "q"    # Search indexed documents
monomind doc list             # List indexed documents with chunk counts
monomind doc gc [--apply]     # Report (or reclaim) superseded versions and dead rows
monomind doc export           # Export as OKF bundle
```

### OKF — Open Knowledge Format

Portable interchange format for knowledge bases. Each document becomes a Markdown file with YAML frontmatter plus an `index.md` linking them all, in [OKF 0.3](../commands/memory.md#okf-transfer-format). Use it to move knowledge between projects or back up your Second Brain.

```bash
monomind doc export -o ./bundle -s shared    # Export
monomind doc import ./bundle -s shared       # Import
/mastermind:okf-export -o ./bundle           # Slash command
/mastermind:okf-import ./bundle              # Slash command
```

---

## 5. Cross-Session Persistence

Cross-session memory capture is handled by the mechanisms already described above — the pattern store / episodic recall in section 2 — not by a separate `AutoMemoryBridge` class. That class has been removed from source entirely (no file, no export), and so has the `auto-memory-hook.mjs` helper that only printed "skipped" at SessionStart and Stop (#417). Don't reference `AutoMemoryBridge` as a live component.

Memory does **not** all live in the project's `.monomind/`, despite what earlier revisions of this page said. Flat files, the Monograph code graph, and the org runtime's own store live in the project; the SQLite store that backs the *project's* document index, memory knowledge graph, rules, and patterns lives under your home directory, keyed by a hash of the project path. Which store a given operation touches depends on the `dbPath` it was handed.

### In the project

```
<project>/.monomind/
├── data/
│   ├── auto-memory-store.json  ← legacy; read if present, no longer written
│   ├── ranked-context.json     ← legacy; read if present, no longer written
│   └── pending-insights.jsonl  ← legacy; read and deleted, no longer written
├── neural/
│   └── patterns.db          ← hooks intelligence pattern store
│                              (patterns.json fallback)
├── episodic/
│   └── episodes.jsonl       ← episodic memories, keyword-matched at prompt time
├── knowledge/
│   ├── doc-metadata.jsonl   ← Second Brain: indexed-document metadata log
│   └── chunks.jsonl         ← NOT the document store: a keyword index of
│                              project instruction files (CLAUDE.md,
│                              CLAUDE.local.md, README.md, docs/todo.md,
│                              depth-1 doc/ and docs/ files, …) plus
│                              monograph god-nodes, rebuilt by the
│                              session-restore hook
├── org-memory/
│   └── memory.db            ← org runtime memory store, shared by every org
│                              rooted here (`orgMemoryDbPath`)
└── monograph.db             ← Monograph code graph
```

### In your home directory

```
~/.monomind/
├── projects/<dir-name>-<sha256-prefix>/
│   ├── lancedb/
│   │   └── memory.db        ← the project memory store: document chunks
│   │                          (knowledge:<scope>), kg:nodes, kg:edges,
│   │                          rules, patterns, embeddings
│   └── origin.json          ← which project path this directory belongs to
└── global-brain/
    └── memory.db            ← personal cross-project brain (scope `global`)
```

**Why `lancedb`?** LanceDB was replaced by SQLite in July 2026. The directory keeps its old name purely for back-compat path resolution — it holds a `better-sqlite3` database (or a `sql.js` WASM one if the native binding will not load), never LanceDB data. Renaming it would strand existing installs, so the name stays and this note explains it ([`memory-bridge.ts`](packages/@monomind/cli/src/memory/memory-bridge.ts), [`getDbPath`](packages/@monomind/cli/src/memory/memory-bridge-paths.ts#getDbPath)).

**Why a home directory at all?** The store is namespaced by a hash of the resolved project root ([`memory-bridge-paths.ts → projectDataDir`](packages/@monomind/cli/src/memory/memory-bridge-paths.ts#projectDataDir)) so it always lands on the home volume — exFAT/SMB project volumes broke the original engine's atomic renames. Run `monomind memory stats` if you need the resolved path for the current project rather than deriving it by hand — it reports the real on-disk location ([`memory-admin.ts → statsCommand`](packages/@monomind/cli/src/commands/memory-admin.ts#statsCommand)). There is no single command that maps every subsystem to its store yet.

**Path overrides.** A caller may pass a custom store path, but a traversal guard accepts it only if it resolves inside the project root, that project's home data directory, or the global brain — anything else silently falls back to the project default ([`memory-bridge-paths.ts → getDbPath`](packages/@monomind/cli/src/memory/memory-bridge-paths.ts#getDbPath)). This is why org memory lives at `<project>/.monomind/org-memory` rather than somewhere outside the tree.

**Scoping.** The memory knowledge graph's `kg:nodes`, `kg:edges`, and `rules` namespaces are fixed strings for project knowledge. An org run scopes them by org name — `kg:nodes:org:<name>` and so on ([`memory-kg-model.ts → kgNamespaces`](packages/@monomind/cli/src/memory/memory-kg-model.ts#kgNamespaces), [`org-memory.ts → orgKgScope`](packages/@monomind/cli/src/orgrt/org-memory.ts#orgKgScope)) — so orgs rooted at the same project keep separate graphs inside the one `org-memory` store.

Sessions read the project graph. To read an org's graph, pass `org: "<name>"` to `memory_kg_search` or `memory_kg_stats`: the call reads that org's scope in `<project>/.monomind/org-memory` and never writes to it, and the result carries `org`. An org rule is a node in the `rules` node set, so `nodeSet: "rules"` finds one. `monomind org memory <name> promote <run-ref>` shares a run's claims with the project graph. `monomind doctor -c kg` reports each org graph apart from the project graph, and warns when only the org graphs hold knowledge.

---

## 6. Learning Pipeline

The lean build records trajectories and outcomes rather than training a neural model.
During `session-end` and `consolidate`:

- **Trajectory + outcome logging** — steps and trajectories are recorded (`intelligence.ts`); command and route outcomes are tracked (`command-outcomes.ts`, `route-outcomes.ts`)

The hook helpers no longer consolidate outcomes into `auto-memory-store.json` (`intelligence.cjs` was removed). There is no `learning` or `patterns` background worker; the <!-- doc-count:workers -->9<!-- /doc-count:workers --> workers are listed by `monomind hooks worker list`.

---

## 7. Troubleshooting

### `memory store` fails with `table memory_entries has no column named embedding`

This is an **environment issue, not a code bug** — and for current installs it is already fixed upstream.

**Root cause (historical):** the canonical backend (`@monoes/memory`'s `SQLiteBackend`) prefers `better-sqlite3` (native). `better-sqlite3` **v11**'s native binding had no prebuild for bleeding-edge Node majors (e.g. **Node 26**) and could not compile against their V8 API, so the backend fell back to **sql.js (WASM)** — where `store` fails against the canonical schema. (The CLI's legacy inline-embedding SQL is the *fallback-for-when-the-bridge-is-down* path; it is not the cause.)

**Fix (current):** upgrade `@monoes/memory` to **1.0.14+**, which makes `better-sqlite3` **v12** a mandatory dependency. v12 ships prebuilt bindings for Node 22, 24, and 26 on darwin/linux/win (x64 + arm64, glibc + musl), so the native backend loads on current Node with no toolchain:

```bash
npm install @monoes/memory@latest   # or update monomind, which depends on it
monomind memory store -k smoke --value "test"   # succeeds; SQLiteBackend active
```

If you are pinned to an old `@monoes/memory` (<1.0.14), the workaround is Node 22 (LTS) + `pnpm rebuild better-sqlite3`. Confirm the active backend with `monomind doctor` — it should report the native SQLite path, not sql.js.

### `Vector: No` on stored entries

Embeddings are generated by a local model that is never downloaded implicitly: the embedder loads with `local_files_only`. If the model isn't on disk, entries store fine and are **keyword-searchable**, but have no vector (`Vector: No`). Fetch it once while online:

```bash
monomind download-embeddings   # models and reranker; or: monomind init --with-embeddings
```


---

## Second Brain quick tour (moved from the README)

Drop documents (Markdown, TXT, PDF, DOCX) anywhere in your project and run `monomind init` — the Second Brain activates itself. No flags, no configuration, no accounts. Indexing and search run on your machine: a local embedding model (`Alibaba-NLP/gte-modernbert-base`, 768-dim, via transformers.js) and a local SQLite vector store. **Your notes are indexed and stored locally** — but the excerpts search returns are injected into your AI tool's prompts, and go to its model provider with the rest of the prompt.

From then on, every substantive prompt you type in Claude Code is automatically answered *with your own knowledge in context* — a hook retrieves the most relevant excerpts and injects them before Claude starts thinking. The hook injects excerpts only when the project's paired dashboard server answers it (it runs when started with `monomind ui` or by `monomind org run`; it starts with a Claude Code session only after `monomind init --dashboard` or with `MONOMIND_DASHBOARD_AUTOSTART=1`) and semantic search can run with the embedding model on disk; otherwise it injects nothing and prints a once-per-session setup notice, unless `MONOMIND_SECOND_BRAIN_KEYWORD_FALLBACK=1` is set to opt back into keyword-only injection and the local `.monomind/knowledge/chunks.jsonl` fallback (which holds project instruction files and monograph god-nodes rather than your ingested documents — [`route-handler.cjs`](.claude/helpers/handlers/route-handler.cjs)). Ask "when do new parents get time off" and the parental-leave section of your handbook is already on the table, even though you never used the word "leave". Excerpts arrive in a delimited block, each labelled with its source and marked as quoted material. Captured web pages and the notes highlighted on them are left out of it unless the project's `.monomind/second-brain.json` has `"injectCaptures": true`; `knowledge_search` and `doc search` still return them.

An excerpt goes in only when the evidence that found it clears a floor; otherwise nothing is injected (#900). A hit the vector search returned needs an unblended cosine of 0.79, and usage feedback cannot raise it. A hit found by its words alone needs 0.81 IDF-weighted coverage of the query. On the opt-in keyword fallback (`MONOMIND_SECOND_BRAIN_KEYWORD_FALLBACK=1`), a chunk needs 0.70 coverage of the prompt's substantive words, matched as whole words. Each floor was chosen so that no dev question without an answer in the retrieval gate's corpus reached it, the cosine one with the default embedding model. Questions on a document's topic that it does not answer score as high as real answers, so few excerpts clear these floors and most prompts get none ([report](../reports/knowledge-injection-floor-2026-12-09.md)). Knowledge-graph triplets are not injected. Neither is text from `CLAUDE.md` or `CLAUDE.local.md`, which the session already holds. An excerpt goes in once per session. `"relevanceFloor"` in `second-brain.json` replaces all three floors; before #900 it set one score floor, so a value chosen to loosen semantic hits now loosens keyword-only hits too. After `/compact` an excerpt shown earlier in the session is not shown again, although it has left the context. To compare against memory off, `MONOMIND_SECOND_BRAIN=off` turns injection off, and `"holdout": 0.5` holds out half of all sessions, chosen by session id. A held-out session runs the same search but injects nothing. Each prompt adds a line to `.monomind/metrics/second-brain.jsonl` with its arm, the tokens it injected (`tokens`), or in the holdout the tokens it would have injected (`heldTokens`); prompt text is never logged.

Two options in `second-brain.json` are off unless you set them (#900). `"fusedGate": true` (or `MONOMIND_SECOND_BRAIN_FUSED_GATE=1`; a number between 0 and 1 sets your own floor) judges each hit by one fused score instead, 0.6 x the unblended cosine + 0.4 x the query coverage, against a floor of 0.74. The floor is calibrated the same way, with the same local model, and `scripts/calibrate-injection-gate.mjs` reproduces it. On the gate's 30 answerable questions it injected the right excerpt for 6, against 1 for the cosine floor alone, and nothing for any of the 34 questions without an answer; it replaces `relevanceFloor` and applies to the dashboard search only, not to the keyword fallback. `"holdoutBy": "prompt"` makes `holdout` hold out that share of prompts instead of sessions, chosen by a hash of the session id and the prompt, so one session sees both arms. Neither is the default, and no comparison on real task outcomes has been run.

```bash
monomind doc ingest ./notes        # index documents (init + session-start do this automatically)
monomind doc search -q "pricing psychology in checkout"   # semantic search, by meaning not keywords
monomind doc list                  # what's indexed
monomind doc export                # portable OKF bundle — move your brain between machines
```

> **Optional spreadsheet support:** `monomind init` never downloads SheetJS. To extract `.xlsx` or `.xls` files, install it only when you need it: run `pnpm add xlsx` in a project using a local/npx Monomind install, or `npm install -g xlsx` when Monomind is installed globally. Until then, those files index with empty text while the rest of document ingestion continues; `.ods` falls back to XML extraction and needs no `xlsx`.

**And it follows you across projects.** Ingest a path from *outside* the current project (`monomind doc ingest ~/notes`, or add `--global`) and it lands in your personal global brain at `~/.monomind/global-brain` (override with `MONOMIND_GLOBAL_BRAIN_DIR`) — kept as a sibling of `~/.monomind/projects` specifically so `monomind cleanup --data` can never prune it — searchable from every project on the machine. All retrieval (CLI search, per-prompt injection, the dashboard) merges both stores automatically, with project knowledge winning ties and global hits labeled `[global]`. `doc export --global` moves your whole brain between machines as an OKF bundle — a file you move yourself, with no cloud service involved.

Retrieval quality is a tested invariant, not a hope: a golden-set eval (paraphrase queries against notes written in different vocabulary) runs in CI with an 80% recall bar. A nightly workflow (`knowledge-gate-nightly.yml`) repeats the retrieval gate with the real embedding model (`MONOMIND_RETRIEVAL_GATE_MODEL=real`), runs the hook latency cases at 50,000 stored chunks and keeps the JSON reports as an artifact; `MONOMIND_RETRIEVAL_GATE_SCHEDULED=1` makes the first-attempt share and the p95 of a fresh server's first requests count, where a pull-request run only reports them.

> **Privacy note:** the embedding model is fetched from HuggingFace's CDN only when you ask for it (`monomind download-embeddings`, `monomind init --with-embeddings` or `monomind doc eval --provision-model`), then cached locally. That download is the only outbound request the Second Brain's indexing and search make — your documents and queries are processed locally. Excerpts injected into a prompt are a different matter: they go to your AI tool's model provider with that prompt. Without the model, explicit search (`doc search`, `knowledge_search`, `memory search`) degrades to keyword matching, per-prompt injection stays off unless `MONOMIND_SECOND_BRAIN_KEYWORD_FALLBACK=1` is set, and `monomind doctor` tells you how to fetch it.

> **Which model where?** Semantic task routing and code-graph search use `Snowflake/snowflake-arctic-embed-xs` (384-dim, ~88 MB). The Second Brain document index and the persistent memory store use `Alibaba-NLP/gte-modernbert-base` (768-dim, ~154 MB); `MONOMIND_EMBEDDING_TIER=fast` switches those two to the smaller model. See [Embeddings](../commands/memory.md#hybrid-search-architecture--options) for the per-subsystem detail.


---

## Persistent memory at a glance (moved from the README)

Every session, every agent, every org writes to a persistent memory store that survives across sessions — text plus embedding vectors in local SQLite (better-sqlite3, pure-WASM fallback), embedded by a local model. No cloud vector database and no API keys; the store itself uploads nothing. Entries recalled into a prompt go to your AI tool's model provider with that prompt. The next time you run anything, the store holds what earlier sessions recorded about what was built, what failed, and which patterns worked.

```mermaid
graph TD
    Q["Query"]
    H["Hybrid search\ncosine and keyword coverage\nfused into one ranking"]
    E["Episodic and semantic memory\nmemory_entries, default or custom namespace"]
    S["Second Brain documents\nnamespace knowledge:scope"]
    K["Memory knowledge graph\nkg:nodes, kg:edges, rules"]
    G[("Global brain\n~/.monomind/global-brain")]

    Q --> H
    H --> E
    H --> S
    H --> K
    G -.->|merged, project wins ties| H

    style H fill:#F59E0B11,stroke:#F59E0B
    style G fill:#8B5CF611,stroke:#8B5CF6
```

```bash
monomind memory store --key "key insight" --value "…" --namespace my-project
monomind memory search -q "auth implementation"  # semantic (local embeddings) merged with keyword hits
```
