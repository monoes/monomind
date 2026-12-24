# Memory Command Reference (`monomind memory`)

> Reference for `monomind memory` CLI subcommands, search options, and storage management.
> Core store schema: `PRAGMA user_version` 4 | CLI project memory schema: `v3.0.0`

---

## Overview

The `monomind memory` command family provides direct CLI access to Monomind's persistent SQLite memory store (operating in WAL mode). Supports standalone `@monoes/memory` core schema (schema version 4 — `SCHEMA_VERSION` constant at [`sql-schema.ts → SCHEMA_VERSION`](../../packages/@monomind/memory/src/sql-schema.ts#SCHEMA_VERSION), applied via `PRAGMA user_version` — 5 tables: `memory_entries`, `memory_embeddings`, `memory_entry_tags`, `agent_reads`, plus the FTS5 virtual table `memory_entries_fts`) and CLI project memory schema (v3.0.0, 9 tables at [`memory-schema.ts → MEMORY_SCHEMA`](../../packages/@monomind/cli/src/memory/memory-schema.ts#MEMORY_SCHEMA): `memory_entries`, `patterns`, `pattern_history`, `trajectories`, `trajectory_steps`, `migration_state`, `sessions`, `vector_indexes`, `metadata`).

Defined in `packages/@monomind/cli/src/commands/memory.ts` and `memory-transfer.ts`.

---

## Subcommands (16)

| Subcommand | Usage | Description |
|---|---|---|
| `init` | `monomind memory init [-b hybrid\|sqlite\|lancedb] [-p <path>] [-f] [--verify] [--load-embeddings]` | Create the legacy fallback database `.swarm/memory.db` (copied to `.claude/memory.db`), used only when the SQLite memory bridge (`@monoes/memory`) cannot load. The normal store, `~/.monomind/projects/<project>-<hash>/lancedb/`, needs no init: `memory store` creates it. The backend defaults to `hybrid`; `lancedb` is a legacy alias for the SQLite backend. `--verify` (default on) runs verification tests afterwards; `--load-embeddings` pre-loads the ONNX model instead of loading it lazily. `monomind init` runs this automatically unless given `--no-memory`. |
| `store` | `monomind memory store -k <key> --value <val> [-n <ns>] [--ttl <s>] [--tags a,b] [--vector] [-u]` | Store a key-value entry in a namespace (default: `default`). `--ttl` expires it after N seconds, `--vector` stores it as a vector embedding, and `-u, --upsert` replaces an existing key instead of failing. |
| `edit` | `monomind memory edit -k <key> --value <val> [-n <ns>] [-s sqlite\|palace\|knowledge] [--id <id>]` | Update an existing entry, keeping its tags and expiry; a key that does not exist (or has expired) is an error, and nothing is created. `--source palace` or `knowledge` edits a Memory Palace drawer or a knowledge chunk by `--id`. `palace` is a legacy source: it works on `.monomind/palace/drawers.jsonl`, which nothing writes since the Memory Palace helper was removed ([#417](https://github.com/monoes/monomind/issues/417)). |
| `retrieve` | `monomind memory retrieve -k <key> [-n <ns>] [--include-history]` | Retrieve a specific entry by key and namespace; an expired entry is not returned. Alias: `get`. `retrieve`, `search`, `list` and `export` leave out knowledge-graph facts that have been [superseded or invalidated](../concepts/memory.md#facts-that-change) unless given `--include-history`. |
| `search` | `monomind memory search -q <query> [-n <ns>] [-l <n>] [--threshold <0-1>] [-t semantic\|keyword\|hybrid] [--build-hnsw] [--include-history]` | Search memory; the query can also be the first positional argument. Rows are ordered by `Rank` (the score and the matched words combined, less for old entries); `Score` is what the method measured. `--limit` defaults to 10, `--type` to `semantic`. `--type` does not choose the search path: it is not passed to the backend, and the command only warns when the method that ran differs from the one requested. `--build-hnsw` force-builds the HNSW ANN index now; search otherwise builds and uses it automatically once the store passes `MONOMIND_HNSW_THRESHOLD` (default 100,000 embedded entries). |
| `list` | `monomind memory list [-n <ns>] [-t <tags>] [-l <n>] [--include-history]` | List stored entries filtered by namespace and tags; `--limit` defaults to 20. Alias: `ls`. |
| `delete` | `monomind memory delete -k <key> [-n <ns>] [-s lancedb\|palace\|knowledge] [--id <id>] [-f]` | Delete an entry. The default source is the SQLite store. The flag value is still `lancedb`, a historical name: the store is SQLite; `palace` (legacy, see `edit`) and `knowledge` delete by `--id`. `-f` skips the confirmation. Alias: `rm`. |
| `templates` | `monomind memory templates [-t user\|feedback\|project\|reference]` | Print best-practice templates for memory entries. |
| `stats` | `monomind memory stats` | Display memory subsystem database metrics, total entries, embedding coverage, and search usage: searches, how many found nothing, the method mix and the entries returned. |
| `backfill` | `monomind memory backfill [--store project\|global\|org\|profile:<id>] [--dry-run]` | Embed entries stored without a vector or embedded with another model (for example after upgrading from 2.33.2–2.34.0 or changing `MONOMIND_EMBEDDING_TIER`), in every store that exists (or the one named). Needs the embedding model (`monomind download-embeddings`). Safe to repeat and to interrupt; exits non-zero when an entry could not be embedded. `--dry-run` only reports coverage. |
| `relink` | `monomind memory relink [--from <store dir>] [--force]` | Give a renamed or moved project its store back. Without `--from`, lists stores under `~/.monomind/projects` whose directory is gone or is another path to this one. `--from` renames that directory to this project's; a store this project already has is renamed aside (`--force` when it holds entries). Nothing is merged or deleted. |
| `cleanup` | `monomind memory cleanup [--apply \| --dry-run]` | List rows that known monomind tests left in the memory stores, and test directories left in the project. A dry run unless `--apply`, which deletes the listed rows only; directories are never deleted. |
| `kg-cleanup` | `monomind memory kg-cleanup [--org <name>] [--apply \| --dry-run \| --restore <file>]` | Roll back the [heuristic claims](../concepts/memory.md#heuristic-extraction) in the project knowledge graph, or in an org's with `--org`. A dry run unless `--apply`: it counts what would be removed or withdrawn, names the entities removed and lists near-duplicate names (nothing merges them). An apply first writes a backup to `.monomind/data/kg-cleanup/`; `--restore` with that file puts the claims back. Only `heuristic` claims are withdrawn: stated claims, claims older than method recording, rules and session notes are untouched, and an entity a stated relation still names stays. |
| `configure` | `monomind memory configure [-b <backend>] [--path <p>] [--cache-size <mb>] [--hnsw-m <n>] [--hnsw-ef <n>]` | Save memory settings to the project config. HNSW flag defaults: `M` 16, `ef` 200. These values are recorded but not applied: nothing reads them, and the HNSW index is built with its own defaults. Alias: `config`. |
| `export` | `monomind memory export -o <dir> [-f okf] [-n <ns>] [--include-history]` | Export entries to an [Open Knowledge Format (OKF) 0.3](#okf-transfer-format) bundle: one concept file per entry, in a directory per namespace, and a root `index.md`. A key that is not a safe lowercase file name gets a readable name plus a hash, so no two keys share a file. Content, tags and expiry are written exactly; entry metadata is not. Expired entries and closed knowledge-graph facts (without `--include-history`) are skipped and counted, and an earlier file of a fact that has closed since is marked `status: deprecated`. `okf` is the only format. |
| `import` | `monomind memory import -i <dir> [-m] [-n <ns>] [--replace-asserted]` | Import an OKF directory of `.md` files, including bundles from earlier releases. `--namespace` overrides the namespace in each file; `--merge` (default on) skips existing keys, `--merge=false` overwrites them. Content is restored exactly and an expiry is kept; expired files and concepts whose `status` is `deprecated` or unknown are skipped. A file that links outside the directory is not read. Knowledge-graph metadata is never restored. An import never writes the `rules` namespace (or an org's `rules:org:<name>`), and `--merge=false` leaves the text of an asserted knowledge-graph fact as it is, because the fact would keep its asserted standing under new text; both are skipped and counted, and `--replace-asserted` allows the second. The command counts imported, existing, expired, duplicate, superseded, rules, protected, outside and failed entries, and exits non-zero when any failed. |

---

## Hybrid Search Architecture & Options

`monomind memory search` runs two retrieval pathways and merges their results: the union by key, where a semantic hit wins over a keyword hit for the same key and keyword-only hits are appended.

1. **Dense Vector Search**: Powered by `Alibaba-NLP/gte-modernbert-base` (768 dimensions).
2. **Lexical Search**: always runs. SQLite FTS5 when the backend has it; otherwise in-process Okapi BM25 ($k_1=1.2, b=0.75$) for stores of up to 1,500 entries and a token-overlap scan above that (`MONOMIND_BM25=0` uses the scan at every size).

This is the path through the SQLite memory bridge. Only when the bridge cannot load does a legacy sql.js path run instead, a brute-force vector scan over `.swarm/memory.db`.

Results below the similarity threshold are dropped; it defaults to `0.3`
(`DEFAULT_SEARCH_THRESHOLD`,
[`memory-bridge-core.ts`](../../packages/@monomind/cli/src/memory/memory-bridge-core.ts#DEFAULT_SEARCH_THRESHOLD)),
loosened from an earlier `0.7` default that missed relevant paraphrases. Override it per call with
`--threshold <0-1>`.

```bash
# Semantic + keyword search
monomind memory search -q "authentication token expiration handling"

# Search with a stricter threshold than the 0.3 default
monomind memory search -q "authentication token expiration handling" --threshold 0.6

# Force-build the HNSW ANN index now (search uses it automatically above 100,000 entries)
monomind memory search -q "test" --build-hnsw
```

---

## OKF Transfer Format

OKF (Open Knowledge Format) allows exporting and importing memory entries and documents across workspaces using human-readable Markdown files with structured YAML headers. `memory export` and `doc export` write [OKF 0.3](https://github.com/open-knowledge-format/open-knowledge-format/blob/main/SPEC.md):

- The root `index.md` declares `okf_version: "0.3"`; keys already in it are kept.
- Each concept has `generated.by: process:monomind-…-export`. Monomind writes no `verified`.
- A document concept lists its source (`monomind-file:<path>`, or the captured page's URL) with the extracted text's hash in `x-monomind-content-hash`. A Markdown file that already is a concept (it has a `type`) keeps its frontmatter and only gains what it lacks.
- A knowledge-graph edge carries its typed relation in `x-monomind-relation`; a closed one (`--include-history`) has `status: deprecated` and `superseded_by`.

Import never raises trust: frontmatter is text, and a `verified` field changes nothing. A concept that is `deprecated` (or has an unknown `status`) is not imported, and `doc import` removes what an earlier import of that file indexed. Keys Monomind does not write are kept and written back on export. `doc import` reads the Markdown files at the bundle's root only; capture sidecars (`meta.json`, `highlights.json`) in a bundle are ignored. Bundles from earlier releases still import. Releases before this one import a 0.3 memory bundle's root `index.md` as one extra entry.

```bash
# Export memory to OKF bundle
monomind memory export -o ./memory-backup

# Import memory from OKF bundle
monomind memory import -i ./memory-backup
```
