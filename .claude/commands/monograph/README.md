---
name: monograph:README
description: Monograph skills index — build, search, and explore the knowledge graph across code, docs, and PDFs using real CLI subcommands and MCP tools
---

# Monograph Commands

Knowledge graph for code and documents — build, search, and explore relationships across your entire codebase and documentation.

Alias: `monomind kg`

## CLI Subcommands

| Subcommand | Description |
|---|---|
| `monograph build` | Build knowledge graph from code + docs + PDFs |
| `monograph wiki` | Scan all docs and PDFs into a searchable knowledge graph |
| `monograph search` | Search the graph (BM25 / semantic / hybrid) |
| `monograph stats` | Show node/edge counts and top concepts |
| `monograph watch` | Watch for file changes and rebuild incrementally |

## Quick Reference

```bash
# First-time build (code + all docs)
npx monomind monograph build

# Doc/wiki-focused build with Claude semantic extraction
npx monomind monograph wiki --llm

# Search
npx monomind monograph search -q "authentication flow"
npx monomind monograph search -q "pipeline" --mode semantic --label Section

# Stats
npx monomind monograph stats --top 20

# Auto-rebuild on changes
npx monomind monograph watch
```

## Files

- [monograph-build.md](./monograph-build.md) — Full build (code + docs + PDFs)
- [monograph-wiki.md](./monograph-wiki.md) — Doc/PDF-focused wiki build
- [monograph-search.md](./monograph-search.md) — Search the knowledge graph
- [monograph-stats.md](./monograph-stats.md) — Graph statistics
- [monograph-watch.md](./monograph-watch.md) — Watch mode (incremental rebuild)

## MCP Tools

The monograph MCP tools (available in Claude Code via monomind MCP server) provide programmatic access to the graph without invoking the CLI:

| Tool | Use When |
|---|---|
| `npx monomind mcp exec -t monograph_build` | Build/rebuild the graph |
| `mcp__monomind__monograph_query` | BM25 keyword search; returns file + line number |
| `mcp__monomind__monograph_brief` | Start every task — task in plain words → entry points (callers, callees, tests), docs, blast radius |
| `npx monomind mcp exec -t monograph_suggest` | Relevant nodes ranked by task description |
| `mcp__monomind__monograph_context` | 360-degree view of a file: importers, imports, siblings |
| `npx monomind mcp exec -t monograph_neighbors` | Direct connections of a symbol |
| `mcp__monomind__monograph_impact` | What a change to a symbol reaches |
| `npx monomind mcp exec -t monograph_detect_changes` | After editing: changed symbols, their callers and the tests to run |

These are the graph tools the server lists by default. The others, such as `monograph_god_nodes`, `monograph_stats` and `monograph_health` (index staleness), are run from the shell:

```bash
npx monomind mcp exec -t monograph_god_nodes
```

Advanced tools (`monograph_shortest_path`, `monograph_community`, `monograph_cypher` and more) need `MONOGRAPH_MCP_ADVANCED=1`, in front of that command or in the MCP server's `env`. In the server's `env` it also lists every graph tool, and `MONOMIND_MCP_FULL=1` lists every tool.

## Node Types

| Type | Description |
|---|---|
| `File` | Source code or document file |
| `Section` | Markdown heading or document section |
| `Function` | Code function or method |
| `Class` | Code class or interface |
| `Concept` | Extracted semantic concept |
| `PDF` | PDF document chunk |

## Edge Types

| Relation | Meaning |
|---|---|
| `IMPORTS` | Code import dependency |
| `DEFINES` | File defines symbol |
| `TAGGED_AS` | Section tagged with concept |
| `CO_OCCURS` | Concepts appear together |
| `INFERRED` | Claude-extracted semantic relationship |
| `DESCRIBES` / `CAUSES` / `PART_OF` | LLM-enriched semantic edges |

## When to Use CLI vs MCP

- **CLI** (`npx monomind monograph ...`) — One-time builds, manual searches, watching from terminal
- **MCP tools** (`mcp__monomind__monograph_*`) — Claude Code integration, programmatic queries during tasks

## See Also

- `memory` — Vector memory storage (separate from graph)
- `hooks intelligence` — Local pattern/trajectory store
- CLAUDE.md Knowledge Graph section — workflow guidance for multi-file tasks
