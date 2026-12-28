<p align="center">
  <img src="https://raw.githubusercontent.com/monoes/monomind/main/assets/packages/monograph.png" alt="@monoes/monograph" width="600" />
</p>

# @monoes/monograph

[![npm version](https://img.shields.io/npm/v/@monoes/monograph?style=flat-square)](https://www.npmjs.com/package/@monoes/monograph)
[![license](https://img.shields.io/npm/l/@monoes/monograph?style=flat-square)](https://github.com/monoes/monomind/blob/main/LICENSE)
[![node](https://img.shields.io/badge/node-%3E%3D22.22-339933?style=flat-square&logo=node.js&logoColor=white)](https://nodejs.org)

**Code intelligence as a graph** — tree-sitter parses your codebase into a SQLite-backed knowledge graph of files, functions, classes, imports, and call relationships. Query blast radius, find callers, and navigate architecture without grep.

> Part of the [Monomind](https://github.com/monoes/monomind) ecosystem.

## Install

```bash
npm install @monoes/monograph
```

## What it does

Monograph walks your source tree with [tree-sitter](https://tree-sitter.github.io/tree-sitter/), extracts symbols and their relationships, and stores them in a SQLite database. The result is a queryable graph where:

- **Nodes** are files, functions, classes, methods, and exports
- **Edges** are imports, calls, extends, and contains relationships

## CLI usage

```bash
# Build the graph for the current project
monomind monograph build

# Search the knowledge graph (lexical: BM25 FTS, LIKE and fuzzy; the CLI loads no embedder)
monomind monograph search -q "authentication flow"

# Show graph statistics
monomind monograph stats

# Embed graph nodes for semantic search
monomind monograph embed

# Watch for changes and rebuild (full pipeline; unchanged files come from the parse cache)
monomind monograph watch

# Start the LSP server for editor integration
monomind monograph lsp

# Build a document knowledge graph from docs & PDFs (separate from the code graph above)
monomind monograph wiki

# Add compiler-resolved references from a SCIP index (opt-in, see "Importing a SCIP index")
monomind monograph import-scip index.scip
```

> `impact` (blast radius), `god-nodes` (high-centrality files), and freshness/staleness checks have no CLI subcommand — they're MCP-tool-only (`monograph_impact`, `monograph_god_nodes`, `monograph_health`, `monograph_staleness`), see [MCP tools](#mcp-tools) below. `stats` above reports graph size, not freshness — don't confuse the two.

## Programmatic usage

```typescript
import { buildAsync, openDb, searchGraphFused, getMonographImpact } from '@monoes/monograph';

await buildAsync(process.cwd());

const db = openDb('.monomind/monograph.db');
// Keyword search; pass an `embedder` to fuse it with the semantic index.
const results = await searchGraphFused(db, 'where are users authenticated', { limit: 10 });
const impact = getMonographImpact(db, { name: 'login', filePath: 'src/auth/login.ts' });
```

## MCP tools

Monomind's MCP server lists 4 of these by default (`monograph_query`, `monograph_brief`, `monograph_impact`, `monograph_context`); `MONOMIND_MCP_PROFILE=core` lists 8 (adding `monograph_build`, `monograph_suggest`, `monograph_neighbors`, `monograph_detect_changes`). The others in the table run with `monomind mcp exec -t <tool>`, and `MONOGRAPH_MCP_ADVANCED=1` on the server lists all of them with 27 advanced tools:

| Tool | Purpose |
|---|---|
| `monograph_build` | Build or refresh the graph |
| `monograph_suggest` | Start every task — ranked relevant files |
| `monograph_query` | Search over names, comments and code bodies (with embeddings when the model is installed), plus the callers, containers and callees one edge from the hits as supporting context |
| `monograph_brief` | Task text to entry points with signatures, covering docs and blast radius, within an optional `tokenBudget`. Entry points follow the search order; without embeddings it is fused with which candidates call each other. It does not personalise by identifiers mentioned in the task or by edited files |
| `monograph_impact` | Blast radius analysis (upstream + downstream) |
| `monograph_god_nodes` | Most connected code symbols (no files, processes, documents or tests) |
| `monograph_context` | 360° view of a file |
| `monograph_neighbors` | Direct neighbors of a node |
| `monograph_stats` | Graph size statistics |
| `monograph_get_node` | Fetch one node by id |
| `monograph_api_impact` | Where a route is declared, its handler and the handler's callees |
| `monograph_doctor` | Index health diagnostics |
| `monograph_augment` | Graph-RAG context retrieval |
| `monograph_dead_code` | Dead exports, orphan files, stale dist |
| `monograph_detect_changes` | Changes since the default branch: touched symbols, callers, tests to run |
| `monograph_route_map` | HTTP routes with their file and line, and the handler when the source names one |
| `monograph_watch` | Start the file watcher — a full rebuild on file changes |
| `monograph_watch_stop` | Stop the incremental file watcher |
| `monograph_health` | Manual, on-demand staleness check |
| `monograph_staleness` | Staleness check — auto-triggers a background rebuild when the index is 2 or more commits behind HEAD |

`monograph_route_map`, `monograph_api_impact` and `monograph_tool_map` leave out declarations in test files unless called with `includeTests: true`. A handler is linked only where the source names it (the last argument of a route or `server.tool` call, a `handler` property or method, a decorated method, a default export), in the declaring file or a file it imports, or where a function of the same file is named after the tool; an inline function has no symbol, so only the declaration's file and line are given.

## Files left out of the index

Besides ignored directories, symlinks, `.gitignore` and `.monographignore`, files whose names mark them as credential material are never indexed (`.env*`, private keys, `credentials.json` and the like, and data files or files without an extension under `keystore/`, `passwd/` and similar directories). Matching uses the file name and the repository-relative path, so source code under such a directory is indexed. The scan reports how many files it skipped this way.

## Supported languages & Parsers

Monograph utilizes a dual-tier parsing strategy for extracting code structure and symbols.

> **This section is the authoritative source for Monograph's language/grammar counts.**
> Other docs in this repo should link here instead of restating the numbers.

1. **Tree-sitter AST Parsers — 14 grammar modules, 25 supported extensions** (WASM, via `web-tree-sitter`; no native build):
   - **Grammar modules** (one `LanguageConfig` each, [`src/parsers/`](src/parsers/)): `c`, `cpp`, `csharp`, `dart`, `go`, `java`, `kotlin`, `php`, `python`, `ruby`, `rust`, `swift`, `typescript`, `vue` — 14 total. (`typescript` also covers JavaScript; there is no separate JS grammar.) The compiled grammars ship in [`wasm/`](wasm/) and are copied into `dist/wasm/` at build time; set `MONOMIND_WASM_DIR` to load them from another directory.
   - **Extensions**: `.ts`, `.tsx`, `.js`, `.jsx`, `.mjs`, `.cjs`, `.py`, `.go`, `.rs`, `.java`, `.c`, `.h`, `.cpp`, `.cc`, `.cxx`, `.hpp`, `.hxx`, `.cs`, `.rb`, `.swift`, `.php`, `.vue`, `.kt`, `.kts`, `.dart` — 25 total, mapped onto the 14 grammar modules above.
   - **Grammar Loader**: Loads and caches grammars per extension via `getParser(ext)` ([`loader.ts`](src/parsers/loader.ts)). `.vue` files always take the `<script>`-block path: the block is extracted and parsed with the TypeScript grammar ([`vue.ts`](src/parsers/vue.ts)).
   - **Validation**: `getParser()` binds each grammar to a fresh `Parser` before trusting it, and records why a grammar failed to load (MEM-2) so `parseFile()` can report a diagnostic instead of silently returning 0 nodes. A failing `dart` grammar falls back to the regex extractor; other languages have no fallback and yield no symbols.
2. **Regex Fallback Parsers (5 languages, 6 including the `dart` fallback when its tree-sitter grammar fails validation)**:
   - Lightweight regex-based symbol extractors used when a language has no tree-sitter grammar or its grammar fails validation: **Scala**, **Lua**, **Zig**, **PowerShell**, **Elixir**, and (fallback-only) **Dart** ([`language-parsers.ts`](src/parsers/language-parsers.ts)).

### Call edge support

Parsing a language does not mean its calls are in the graph. Each cell says whether that call yields a resolved `CALLS` edge; "—" marks a shape the language does not have. Guesses from a name alone (`AMBIGUOUS`) do not count. [`call-support-matrix.test.ts`](__tests__/integration/call-support-matrix.test.ts) builds a fixture for every extension and fails when a cell differs from the graph. `monograph_impact` and `monograph_context` add a note to an answer about a symbol of any row that is not all "yes": there, "0 callers" does not mean unused.

| Language | Extensions | Calls read from | Bare call, same file | Method on `this` / `self` | Call into another file |
|---|---|---|---|---|---|
| TypeScript, JavaScript | `.ts` `.tsx` `.mts` `.cts` `.js` `.jsx` `.mjs` `.cjs` | syntax tree | yes | yes | yes |
| Python | `.py` | syntax tree | yes | yes | yes |
| Java | `.java` | syntax tree | yes | yes | yes |
| Rust | `.rs` | syntax tree | yes | yes | yes |
| Go | `.go` | syntax tree | yes | yes | yes |
| C# | `.cs` | syntax tree | yes | yes | yes |
| C | `.c` `.h` | syntax tree | yes | — | yes |
| C++ | `.cpp` `.cc` `.cxx` `.hpp` `.hxx` | syntax tree | yes | yes | yes |
| Ruby | `.rb` | not read | no | no | no |
| Swift | `.swift` | not read | no | no | no |
| PHP | `.php` | not read | no | no | no |
| Vue | `.vue` | not read | no | no | no |
| Kotlin | `.kt` `.kts` | not read | no | no | no |
| Dart | `.dart` | not read | no | no | no |
| Scala | `.scala` `.sc` | not read | no | no | no |
| Lua | `.lua` | not read | no | no | no |
| Zig | `.zig` | not read | no | — | no |
| PowerShell | `.ps1` `.psm1` | not read | no | — | no |
| Elixir | `.ex` `.exs` | not read | no | — | no |

- The "another file" calls tested are an imported function (TypeScript, JavaScript, Python), a static method of an imported class (Java, C#), a `use`d function (Rust), a package function under a `go.mod` module path (Go) and the language's usual include, import or same-module call for the rest.
- Python resolves a relative `from .mod import f`, a relative `from ..mod import f`, an absolute `from pkg.mod import f`, the same in a `src/` layout, a test importing a `src/` package, `from mod import f as g`, an import over several lines, `import mod` then `mod.f()`, `import pkg.mod` then `pkg.mod.f()`, `import pkg` then `pkg.mod.f()`, `from . import mod`, a name `__init__.py` imports and passes on, a name `__init__.py` takes with `*`, a name taken with `from mod import *`, and an import inside the calling function. A module is looked for beside the importer, in the directories above it, then under the nearest source root (`src/`, or the directory above a top-level package); `sys.path` settings of the project are not read.
- Python also resolves `obj.method()` on an object of a class of another file and `self.method()` inherited from another file: a receiver is typed by its annotation or by `x = Cls()`, and a class's first base is followed. A variable the file gives values of different types has none, and a class body's names are not seen by its methods. A method on a value of any other kind (the result of a call, an attribute) is at most a guess, and so is one a later base of several provides.
- Go resolves a function of another file of the package, a method of the receiver's type declared in another file, a method on a value of a type of another package, a package imported under another name, and a package named apart from its directory. A package is the directory of its files, found under the `go.mod` module path that prefixes the import, or at the import path when that is a directory of the repository. A method is matched to the type of its receiver; a variable is typed from its declaration on, inside its block, and is never taken for the package of its name; a method on a value whose type the file does not spell out (the result of a call, a field) and a method an embedded struct passes on are at most a guess, and a call through an interface reaches no implementation.
- Java resolves a method inherited from a class of another file, a method of the outer class, from an inner class, a static import, `super.m()`, a class of the same package, not imported, a method on a field of an imported class, and a method on a parameter of an imported class. A bare `m()` is looked for in the classes around the call and their superclasses; a receiver is typed by its declaration (a field, a parameter, a local, `var x = new T()`, an `instanceof` pattern), a local inside its block; a class named by an import or with its package is never taken for one of the same package. Wildcard imports are not followed, overloads of one name are one method, and a method on a value whose type the file does not declare is at most a guess.
- C# resolves a method inherited from a class of another file, a method of the outer class, from a nested class, a `using static` type, a local function, a method of a `partial` class declared in another file, `base.M()`, a class of the same namespace, not imported, a method on a field of an imported class, a method on a parameter of an imported class, a method on a variable assigned `new T()`, and a type named by a `using` alias. A bare `M()` is looked for in the classes around the call and their base classes, then in the types of `using static` directives, and a local function is reached only from the method that declares it. A type is a class of the file, then of the namespaces around the call (in any file or directory, and every file of a `partial` class counts), then of a namespace a `using` imports; two imported namespaces with the same type name give nothing. A receiver is typed by its declaration (a field, a property, a parameter, a local, `var x = new T()`, an `is` pattern, a `catch` or `out` variable), a local inside its block. A capitalized name is taken for a type unless a field, a property or a base class outside the repository may hold it. A method on a value whose type the file does not declare (the result of a call, an element, `var` from a call), a method of an interface, a struct or a record, an extension method, and a `global using` of another project are at most a guess or nothing.
- C resolves a function a header declares, defined in another file, and a function of a header included through another header. A bare `f()` is the definition of the file, then one of a header the file includes, directly or through others (`#include "…"` is looked for beside the file, then as the one file whose path ends in it); otherwise a declaration the file sees, its own or a header's, names a function with external linkage defined anywhere. A `static` function is reached from its own file (and from the files that include the header defining it) only, a name two files define without `static` gives nothing, and a parameter or variable of function pointer type is never taken for a function. Calls through a pointer or a struct field, macros and `.h` files that hold C++ are not followed (a `.h` file is read as C).
- C++ resolves a method inherited from a base class declared in a header, a method defined out of line in a source file, a method on a parameter of a class declared in a header, a method on a variable of a class declared in a header, `Type::f()` of a class declared in a header, `space::f()` of a namespace, and a function a header declares, defined in a source file. A bare `f()` is a method of the class around the call or of its first base class, then a function as in C (the definition of the file, one of an included header, or the external definition of a declaration the file sees); `this->f()` is a method of the class around. A method is found by the class name wherever it is defined, in the class body or out of line; a receiver is typed by its declaration (a field, a parameter, a local, `new T`, `std::unique_ptr<T>`, `std::shared_ptr<T>`), a local inside its block, and a field the class declares types the receiver an out-of-line definition names. An overloaded name, a name two namespaces define, a method of a second base class, a method on a value of a type the file does not spell out (`auto` from a call, the result of a call, an element), a call through a pointer, and templates and macros are at most a guess or nothing. A `.h` file is read as C, so a class declared in one is not seen.
- Rust resolves `Self::f()`, `self.f()` of an `impl` in another file, `module::f()` of a `mod`, `crate::module::f()`, `use … as`, `Type::f()` of an imported type, a method on a parameter of a declared type, and a call inside a macro. A function of an `impl` or `trait` is reached only through its type, never by a bare call. A variable is typed by the `let` or parameter before the call, inside its block, and is never taken for the module of its name; a name a `use` takes from another crate resolves to nothing here. A path inside a macro is not followed, a trait method called through a generic or `dyn` value is at most a guess, and other crates are not read.
- A `.vue` symbol can still have callers: calls in TypeScript and JavaScript files that import it are read. Calls written inside `.vue` files are not.
- A Wails, Tauri or Electron bridge adds `CALLS` edges across languages, whatever this table says.

## SQLite Database Schema

The graph is stored in a WAL-mode SQLite database (`PRAGMA journal_mode = WAL`) managed in [`schema.ts`](src/storage/schema.ts) and [`db.ts`](src/storage/db.ts):

- **`nodes`**: Code symbols and files (`id`, `label`, `name`, `norm_label`, `file_path`, `start_line`, `end_line`, `community_id`, `is_exported`, `language`, `properties`; embeddings live in the separate `node_embeddings` table).
- **`edges`**: Directed relationships between nodes (`id`, `source_id`, `target_id`, `relation`, `confidence`, `confidence_score`, `weight`, `reason`, `evidence`).
- **`communities`**: Hierarchical community clusters (`id`, `label`, `size`, `cohesion_score`).
- **`nodes_fts`**: Trigram-tokenized FTS5 virtual table (`tokenize='trigram'`) indexing `name`, `norm_label`, and `file_path` with sync triggers for rapid symbol and fuzzy text queries.
- **`index_meta`**: Key-value system index metadata (including `last_commit_hash`).
- **`node_bodies_fts`** / **`node_bodies`**: Contentless FTS5 index over code bodies, one or more rows per symbol, with identifiers kept whole and split into their parts. Queries of two or more words search it alongside names and summaries, unless they ask about an agent or a skill.
- Further tables (`node_summaries_fts`, `node_embeddings`, `wiki_pages`, `node_properties`, `suppressions`, `agent_interactions`) support summaries, embeddings, wiki pages and agent history.

## Relationship Types

Monograph defines typed edges ([`types.ts`](src/types.ts), `EdgeRelation`) categorized into structural, static analysis, and semantic relationships:

- **`CONTAINS`**: Parent container to child element (e.g. File contains Class/Function, Class contains Method).
- **`IMPORTS`**: File/Module import dependency (`import { x } from './y'`). In JavaScript and TypeScript, literal `import()`, `require()` and `vi.mock()` count too, named in the edge's `reason`. Specifiers resolve through workspace packages (`exports`, `main`) and `tsconfig` `paths`.
- **`CALLS`**: Function/Method invocation between symbols. JavaScript, TypeScript, Python, Java, Rust, Go, C, C++ and C# call sites come from the syntax tree; other languages get no call edges ([Call edge support](#call-edge-support)). Each edge's `reason` records how it was resolved (`heuristic: same-file`, `same-package` (Go and Java), `import`, `this`, `super` — `EXTRACTED`; `receiver-type`, from an annotation, `new` or a return type, an interface-typed receiver naming the interface's method, and `union <Type>`, each member of a union-typed receiver that has the method — `INFERRED`; `name-only` — `AMBIGUOUS`, a guess). Impact, context, tests and processes follow all but the guesses, which are listed apart. Impact and context also list, as callers "via `Type.method`", the calls of the interface and base-class members a method overrides and the union-typed calls; such a method's answer says it may be incomplete, since a call through a type is not always traced (an untyped value, an object typed only by its shape).
- **`REFERENCES` (`value reference`)**: In JavaScript and TypeScript, a function passed on rather than called (`process.on('exit', cleanup)`, `{ action: run }`, a returned or assigned handler) gets an edge from the symbol that does it, followed through its own declarations and imports only (a member of a namespace import, `ns.run`, is not followed). Impact and context list these apart from the calls, test selection follows them, and such a function is not a dead code candidate.
- **`ENTRY_POINT_OF`**: Entry point symbol associated with an agent process or application workflow.
- **`EXTENDS` / `IMPLEMENTS`**: JavaScript and TypeScript heritage clauses, resolved through the imports and re-exports. A `REFERENCES` edge with the reason `type reference` links the symbol around a type name to its declaration. A name that resolves to nothing in the repository gets no edge. Impact follows all three; context lists what a symbol extends and implements, and who does either to it.
- Additional relations include `DEFINES`, `METHOD_OVERRIDES`, `METHOD_IMPLEMENTS`, `MEMBER_OF`, `STEP_IN_PROCESS`, `PARENT_SECTION`, `TAGGED_AS`, `TESTS`, `HAS_FIELD`, `RE_EXPORTS`, `EXTENDS`, `IMPLEMENTS`, `HAS_METHOD`, `HAS_PROPERTY`, `ACCESSES`, `HANDLES_ROUTE`, `FETCHES`, `HANDLES_TOOL`, `WRAPS`, `QUERIES`, `REFERENCES`, `CO_OCCURS`, and LLM-inferred semantic relations (`DESCRIBES`, `CAUSES`, `CONTRASTS_WITH`, `PART_OF`, `RELATED_TO`, `USES`, `STRUCTURALLY_SIMILAR`).

## Importing a SCIP index

`monomind monograph import-scip <index.scip>` reads an index written by a compiler-backed indexer (`scip-typescript`, `scip-python`, `scip-java`, ... see [scip-code/scip](https://github.com/scip-code/scip)) and adds what it resolved to the graph. It is opt-in: a build never runs it, you run the indexer yourself, and nothing needs installing in this package (the protobuf is read by a small reader in [`src/scip/`](src/scip/), no dependency). The index paths must be relative to the graph root; for an index made in a subdirectory pass `--path-prefix <dir>`. `--dry-run` counts and writes nothing.

```bash
npx @sourcegraph/scip-typescript index --output index.scip   # Apache-2.0; needs Node >= 22.23.4
monomind monograph import-scip index.scip --dry-run          # what would change
monomind monograph import-scip index.scip
```

For each reference occurrence the import finds the symbol of the graph around its line (the file when none is) and the symbol of the graph that holds the definition, then:

- **A pair the build linked already** (`CALLS` or `REFERENCES`) is confirmed: an `evidence` entry `{ "kind": "scip", "weight": 0.95, "note": "scip-typescript 0.6.2: confirmed ..." }` is appended. The row is not replaced, and its `relation` and `reason` stay. A confirmed edge below 0.95 is raised to `EXTRACTED` 0.95 (`--keep-confidence` leaves it), and the note keeps what it was (`was AMBIGUOUS 0.2 (heuristic: name-only)`). A confirmed name-only guess is no longer one: impact and context follow it.
- **Any other pair** gets a new edge: `REFERENCES`, `EXTRACTED`, `confidence_score` 0.95, `reason` `scip: reference`, and an `evidence` entry of kind `scip` naming the indexer and the SCIP symbol. SCIP does not say a reference is a call, so no `CALLS` edge is made.
- **Nothing is deleted** except the `scip: reference` edges of an earlier import of the same files, so the import can be run again after a new index. Edges from a reference held by no symbol (top-level code, and the names of an `import` statement, which scip-typescript does not mark as imports) are only confirmed, never added.

**The edge source marker** is therefore: `evidence` has an entry of `kind` `scip` (an edge the index confirmed or made) and, for the edges it made, `reason = 'scip: reference'`. It lives in `evidence` and `reason` and not in a new column because adding a column to `edges` is a schema migration for every graph; `kind` is the field `EvidenceEntry` already has for this. Tree-sitter edges carry no entry of that kind, so `source` is `scip` when the entry is there and `heuristic` when it is not. A full rebuild drops the edges of the files it re-reads; run the import again after one.

### What it reports, and what it cannot do

The report counts documents, references read, distinct pairs, `added`, `confirmed` (of which `upgraded`), `unconfirmed` (edges of the build between two indexed files that no reference of the index matches), `fileLevelSkipped`, and the references it could not place. Limits:

- References to **local symbols** (parameters, local variables, nested functions, closures) are not imported: a local symbol is named `local N`, so there is no name to find its node by. References to symbols defined outside the index (libraries) have no definition to find. Together they are the bulk of what is not placed (31,153 of 47,586 references on this package's own index, not told apart in the report). Because of that, `unconfirmed` is an upper bound on the wrong edges, not a count of them: the build's same-file calls to a local function show up in it.
- Only references between symbols the graph has a node for are placed, so the graph's own coverage (languages, anonymous functions, object members) bounds the result. `definitions with no graph node` counts the rest (parameters and modules among them).
- The edge between a reference and its holder is a `REFERENCES`; a call is not told from a reference, and `EXTENDS`/`IMPLEMENTS` edges are not made from the index's relationships.
- The target is chosen by name within the defining line's symbols; an overload or a merged declaration with several nodes resolves to the innermost one on that line.
- The whole index is read into memory (up to 2 GiB) and walked twice.
- It checks the indexer's output only through a real 2 KB index (`__tests__/fixtures/scip/`, scip-typescript 0.6.2) and a generated one; scip-python, scip-java and the others were not run.

### Measuring recall and precision with the accuracy gate

The gate ([`__tests__/accuracy-gate/`](__tests__/accuracy-gate/), #873) scores the graph's `CALLS` edges, keyed by caller file, target file and name, against the TypeScript checker's resolved calls (`computeTruth`, `scoreCalls`). `graphCalls(db, source, relations)` takes the edges by source: `'scip'` (confirmed by the index), `'unconfirmed'` (not), or `'all'`.

1. Build the graph and index the same sources, import, then score the two halves against the same truth: `scoreCalls(graphCalls(db, 'scip'), truth, slice).precision` is the precision of the edges a compiler-backed index agrees with (expected near 1), and the same call on `'unconfirmed'` is the precision of the heuristic edges alone. The difference between those and `graphCalls(db)` before the import says how much of the heuristic graph's error the index can name. This is the issue's "edge precision against the heuristic graph".
2. **Recall of `CALLS` does not change**: the import adds no `CALLS` edges, so `scoreCalls(...).recall` is the same before and after. To see what the added edges recover, score `graphCalls(db, 'all', ['CALLS', 'REFERENCES'])` against the truth before and after: the recall rises by the truth calls only a `REFERENCES` edge now covers, and the precision of that set falls, since a reference is not always a call.
3. Run it on the nightly repository gate (`pnpm --filter @monoes/monograph run eval:accuracy`) with an index of the packages it scores. The gate takes its baseline from the build, so an index must be produced and imported in the measurement script; this was not done here.

Measured on this package (`packages/@monomind/monograph`, 242 indexed files, scip-typescript 0.6.2, Apple silicon, Node 22.24): indexing 2.6 s and 332 MB peak (the indexer's), graph build 1.7 s, import 0.13 s with the process at 250 MB (a build of the same graph: 240 MB). Of 3,221 `CALLS` and `REFERENCES` edges of the build between indexed files, 3,029 (94%) matched a reference of the index, 192 did not; the import added 761 edges (the ones looked at were references to module-level constants inside functions, which the build only links for functions), and left 1,172 file-level references unadded. Counting the build's edges between non-test files whose holder is a symbol: of 1,341 `type reference` edges, 1,340 were confirmed; of 781 same-file calls, 652; of 14 `name-only` guesses (`AMBIGUOUS`), 3. These are agreement counts with the index, not precision against the type checker.

## Graph Freshness & Git Staleness Tracking

Monograph detects when the graph is behind the git repository ([`git-staleness.ts`](src/staleness/git-staleness.ts)). Detection reads only git; bringing the graph up to date, by `incremental` build or watcher, runs the full pipeline again:

- **Commit Verification**: Compares stored `last_commit_hash` in `index_meta` against `git rev-parse HEAD`.
- **Change Diffing**: If hashes diverge, executes `git diff --name-only <indexedCommit>..HEAD` to populate `changedSince` files.
- **Divergence Timestamp**: Identifies `staleSince` ISO timestamp via `git log --format="%ai" <indexedCommit>..HEAD --reverse --max-count=1`.
- **Parse Cache**: Unchanged files are not re-parsed (`.monomind/parse-cache`, keyed by mtime/size, content hash and extractor build). A new package version or changed extractor re-parses everything.

### Incremental Watch Mode

`monomind monograph watch` (and the `monograph_watch` MCP tool) debounces file changes by 3s ([`watcher.ts`](src/watch/watcher.ts)), then runs a rebuild for the changed batch via `buildIncrementalAsync` ([`orchestrator.ts`](src/pipeline/orchestrator.ts)):

- **What triggers it**: code files and documents (`.md`, `.mdx`, `.txt`, `.rst`, `.pdf`). Documents do not trigger a code-only index, and neither does the build's own `GRAPH_REPORT.md` (or `MONOGRAPH_REPORT_PATH`).
- **Rebuild, not patch**: `buildIncrementalAsync` runs a full `buildAsync` so cross-file relationships and derived analyses (communities, god-nodes) stay correct; the parse cache lets unchanged files skip re-parsing.
- **Same as a clean build**: every build rewrites the graph in one transaction, so it equals `--force` into an empty database. Narrowing the scope to code removes documents; a build that states no scope keeps the stored one. Only annotator properties and LLM-inferred concept relations carry over (`--force` drops them).
- **Deferred Full Rebuild**: After `FULL_REBUILD_IDLE_MS` (60s) with no further activity, watch mode runs one more full rebuild to refresh aggregate phases (communities, god-nodes, surprises, churn, report).
- **Idle stop**: The watcher stops itself after 30 minutes with no changes (`idleTimeoutMs`).

## Links

- [GitHub](https://github.com/monoes/monomind)
- [Documentation](https://monoes.github.io/monomind/)
- [Issues](https://github.com/monoes/monomind/issues)

## License

Apache-2.0

