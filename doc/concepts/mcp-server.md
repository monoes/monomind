# MCP Server Architecture & Integration Reference

> Public reference for the MonoMind Model Context Protocol (MCP) subsystem.
> Core Protocol Engine: `@monoes/mcp` | CLI Integration: `@monoes/monomindcli` (versions: see [CHANGELOG.md](../../CHANGELOG.md); only `monomind` and `@monoes/monomindcli` track the release number)

---

## Overview & Dual-Package Architecture

MonoMind provides a complete Model Context Protocol (MCP) subsystem, split into two dedicated packages:

1. **Core Protocol Engine (`@monoes/mcp`)**  
   - Located at `packages/@monomind/mcp/` ([package.json](packages/@monomind/mcp/package.json)).  
   - Standalone, lightweight protocol engine implementing stdio, HTTP (Express/Cors/Helmet), and WebSocket (`ws`) transports, connection pooling (`src/connection-pool.ts`), tool registry with JSON Schema validation (`src/tool-registry.ts`, `src/schema-validator.ts`), prompt registry (`src/prompt-registry.ts`), resource registry (`src/resource-registry.ts`), rate limiting, and session lifecycle management.

2. **CLI Integration Package (`@monoes/monomindcli`)**  
   - Located at `packages/@monomind/cli/` ([package.json](packages/@monomind/cli/package.json)).  
   - Integrates the MCP engine into the CLI, exposing `monomind mcp` CLI subcommands, background daemon process management, and over 30 domain-specific tool modules under `src/mcp-tools/`.

---

## Server Entry Points

The subsystem exposes these entry points. The MCP entry `monomind init` registers is `monomind mcp start`, which, with piped stdin and no further arguments, takes the stdio fast path in `bin/cli.js`. The three stdio loops differ in the server version they report:

| Entry Point | Location | Description & Behavior |
|---|---|---|
| **`monomind mcp start` fast path (registered by `init`)** | `bin/cli.js` ([`handleMessage`](packages/@monomind/cli/bin/cli.js#handleMessage)) | Taken when stdin is piped and the arguments are exactly `mcp` or `mcp start` (any flag goes to the full `mcp start` command instead). Answers `initialize` with protocol `2024-11-05` and `serverInfo.version` read from the package's `package.json`. |
| **Binary Stdio Server (`monomind-mcp`)** | `bin/mcp-server.js` ([`handleMessage`](packages/@monomind/cli/bin/mcp-server.js#handleMessage)) | Separate stdio loop for `claude mcp add monomind -- monomind-mcp`. Answers `initialize` with protocol `2024-11-05` and a hard-coded `serverInfo.version` of `'3.0.0'` ([`bin/mcp-server.js → VERSION`](packages/@monomind/cli/bin/mcp-server.js#VERSION)), not the package version. The in-process stdio handler ([`mcp-stdio-handler.ts → handleMCPMessage`](packages/@monomind/cli/src/mcp-stdio-handler.ts#handleMCPMessage)) also hard-codes `2024-11-05` and `'3.0.0'`. The `@monoes/mcp` engine behind `mcp start -t http\|websocket` declares protocol `2025-11-25` ([`server-core.ts`](packages/@monomind/mcp/src/server-core.ts)). |
| **CLI Command Module (`monomind mcp`)** | `src/commands/mcp.ts` ([`mcpCommand`](packages/@monomind/cli/src/commands/mcp.ts#mcpCommand)) | Provides 10 CLI subcommands: `start`, `stop`, `status`, `health`, `restart`, `tools`, `toggle`, `exec`, `logs`, `verify` (run it after `claude mcp add` to confirm the server answers). A hidden `monoes-proxy` subcommand is an internal stdio-to-HTTP proxy that Claude Code spawns; you do not run it. |
| **Daemon Process Manager (`MCPServerManager`)** | `src/mcp-server.ts` ([`MCPServerManager`](packages/@monomind/cli/src/mcp-server.ts#MCPServerManager)) | Manages background MCP server processes, PID lifecycle (`~/.monomind/mcp.pid`), port binding, and background logging. |

---

## MCP Tool Categories & Modules

The CLI registers and exports domain tool modules under `packages/@monomind/cli/src/mcp-tools/` ([index.ts](packages/@monomind/cli/src/mcp-tools/index.ts)).

### Key Tool Categories

| Category | Source File | Tools Included |
|---|---|---|
| **Guidance** | [`guidance-tools.ts`](packages/@monomind/cli/src/mcp-tools/guidance-tools.ts) | `guidance_capabilities`, `guidance_recommend`, `guidance_discover`, `guidance_workflow`, `guidance_quickref` |
| **Monograph** | [`mcp-tools/monograph/`](packages/@monomind/cli/src/mcp-tools/monograph/) (`monograph-tools.ts` is now a re-export shim, not the source) | `monograph_build`, `monograph_query`, `monograph_suggest`, `monograph_brief`, `monograph_impact`, `monograph_context`, `monograph_neighbors`, and 40 more — see [Monograph concept doc](../concepts/monograph.md) for the full 20-default/27-advanced-gated breakdown |
| **Memory** | [`memory-tools.ts`](packages/@monomind/cli/src/mcp-tools/memory-tools.ts) | `memory_pattern-search` (not advertised by default), `memory_pattern-store`, `memory_feedback`, `memory_kg_ingest`, `memory_kg_search` |
| **Second Brain** | [`knowledge-tools.ts`](packages/@monomind/cli/src/mcp-tools/knowledge-tools.ts) | `knowledge_ingest`, `knowledge_search`, `knowledge_remove` |
| **Pick** | [`pick-tools.ts`](packages/@monomind/cli/src/mcp-tools/pick-tools.ts) | `pick` — best agents and skills for a task, the same JSON as `monomind pick --json` plus a one-line `summary`; input `{ task, kind?: agents\|skills\|both, categories?, top?: 1-20 }`. In the core set, so advertised by default. `hooks_route`, `hooks_pre-task`, `hooks_explain` and `guidance_recommend` rank through the same picker; `hooks_route_semantic` asks it before embeddings (see [Routing](./routing.md); what it ranks: [Agents & Skills](./agents-and-skills.md)) |
| **Org skills** | [`org-skill-tools.ts`](packages/@monomind/cli/src/mcp-tools/org-skill-tools.ts) | `org_skill_show` — read one Org-library skill, the `invoke` of every `source: "org"` skill `pick` returns (`mcp__monomind__org_skill_show {"name":"<name>"}`); input `{ name }` (a skill name, `^[a-z0-9][a-z0-9-]{0,63}$`), returns `{ name, description, tags, tools, origin, body, files }` or `{ error }`. Local and read-only; a catalog skill is served only while its entry is active for `org` and its package verifies. In the core set, so advertised by default |
| **Monomind Tool Index** | [`monomind-tools.ts`](packages/@monomind/cli/src/mcp-tools/monomind-tools.ts) | `monomind_tool_search` |
| **Tasks & System** | [`task-tools.ts`](packages/@monomind/cli/src/mcp-tools/task-tools.ts), [`system-tools.ts`](packages/@monomind/cli/src/mcp-tools/system-tools.ts) | `task_create`, `task_status`, `system_status` |
| **Browser & Terminal** | [`browser-tools.ts`](packages/@monomind/cli/src/mcp-tools/browser-tools.ts), [`terminal-tools.ts`](packages/@monomind/cli/src/mcp-tools/terminal-tools.ts) | `browser_open`, `browser_snapshot`, `browser_click`, `browser_fill`, terminal execution |

### Default Advertised Roster

`tools/list` advertises a lean core of <!-- doc-count:mcp-tools-default -->22<!-- /doc-count:mcp-tools-default --> tools by default ([`mcp-client-roster.ts`](packages/@monomind/cli/src/mcp-client-roster.ts), `CORE_ADVERTISED_TOOLS`), about 16 KB of schema:

- **Monograph:** `monograph_build`, `monograph_query`, `monograph_suggest`, `monograph_brief`, `monograph_impact`, `monograph_context`, `monograph_neighbors`, `monograph_detect_changes`
- **Picking and discovery:** `pick`, `org_skill_show`, `monomind_tool_search`
- **Second Brain:** `knowledge_search`, `knowledge_ingest`, `knowledge_remove`
- **Monodesign:** `monodesign_detect`, `monodesign_fix`, `monodesign_palette`
- **Memory:** `memory_pattern-store`, `memory_feedback`, `memory_kg_ingest`, `memory_kg_search`, `memory_kg_stats`. The generated CLAUDE.md, GEMINI.md and AGENTS.md and the Stop hook's session distil request name these directly.

Every other tool, including the `agent_*`, `task_*`, `session_*`, `config_*`, `system_*`, `guidance_*` and `hooks_*` state-file tools and `mcp_status`, is still registered, and the server answers a `tools/call` for it by name. It is not in `tools/list`, though, and the server never sends `notifications/tools/list_changed`, so a host that offers the model only the listed tools (Claude Code does) cannot call it. `monomind_tool_search` finds it and returns its schema; to run it, set `MONOMIND_MCP_FULL=1`, use `monomind mcp exec <tool>` ([`mcp-tool-commands.ts`](packages/@monomind/cli/src/commands/mcp-tool-commands.ts)), or send the JSON-RPC `tools/call` yourself. The exception is the 27 advanced graph tools (`monograph_shortest_path`, `monograph_community`, `monograph_cypher` and others): they exist only when `MONOMIND_MCP_FULL=1` or `MONOGRAPH_MCP_ADVANCED=1` is set, on the server or in front of `mcp exec`. `MONOGRAPH_MCP_ADVANCED=1` on the server also advertises every `monograph_*` tool beside the default roster. Set `MONOMIND_MCP_FULL=1` on the server to advertise the whole registry (<!-- doc-count:mcp-tools-full -->231<!-- /doc-count:mcp-tools-full --> tools, about 100 KB). Set `MONOMIND_MCP_PROFILE=lean` to advertise only six (`monograph_query`, `monograph_brief`, `monograph_impact`, `monograph_context`, `pick`, `monomind_tool_search`); the rest of the default roster is found through `monomind_tool_search`, with the same limits on calling it.


### Token cost by profile

Every advertised tool's schema is sent to the model at the start of each session, so the roster size is a fixed token cost.

| Profile | Tools advertised | Approximate cost | How to select |
|---|---|---|---|
| Default | <!-- doc-count:mcp-tools-default -->22<!-- /doc-count:mcp-tools-default --> | about 4k tokens | nothing to set |
| Full | <!-- doc-count:mcp-tools-full -->231<!-- /doc-count:mcp-tools-full --> | about 26k tokens | `MONOMIND_MCP_FULL=1` |
| Lean | 6 | about 1k tokens; only code-graph navigation, `pick` and `monomind_tool_search` | `MONOMIND_MCP_PROFILE=lean` |

`monomind init` keeps the default profile. To opt in to lean, add the variable to the server entry's `env` in `.mcp.json`:

```json
{
  "mcpServers": {
    "monomind": {
      "command": "npx",
      "args": ["-y", "monomind@<version>", "mcp", "start"],
      "env": { "MONOMIND_MCP_PROFILE": "lean" }
    }
  }
}
```

With the Claude Code CLI, `claude mcp add monomind -e MONOMIND_MCP_PROFILE=lean -- npx -y monomind@<version> mcp start` does the same. Tools outside the roster stay registered; `monomind_tool_search` returns their schemas. `monomind init --force` keeps an `env` value you set.

---

## Guidance Tools (`guidance_*`)

The guidance suite ([src/mcp-tools/guidance-tools.ts](packages/@monomind/cli/src/mcp-tools/guidance-tools.ts)) equips AI assistants with capability discovery and workflow recommendations:

1. `guidance_capabilities`: Inspect system capability status and active enforcement gates.
2. `guidance_recommend`: Get recommended capability areas, tools and workflow for a task, plus a top-level `agents` array (`{ name, confidence, reason }`) from the central picker. Capability areas no longer carry an `agents` list.
3. `guidance_discover`: Discover relevant tools and commands dynamically for a given task prompt.
4. `guidance_workflow`: Retrieve step-by-step workflow guides for complex multi-agent or memory operations.
5. `guidance_quickref`: Generate quick reference cards for submodules, CLI commands, and MCP schemas.

---

## Setup & Configuration

### Standard Stdio Registration (Claude Code & Antigravity)

```bash
claude mcp add monomind -- npx -y monomind@latest mcp start
```

### Generated entries are version-pinned

`init` pins the MCP entries it generates (`.mcp.json`, Codex, OpenCode, Kimi Code, Antigravity) to the monomind version that ran it: `npx -y --package=@monoes/monomindcli@<version> monomind mcp start`. A floating `@latest` re-resolves the npm dist-tag on every start (3–4 s), can hang on a cold npx cache, and can change version mid-session. Pass `--pin latest` (or `--no-pin`) to keep `monomind@latest`, or `--pin <version>` for another version. After upgrading monomind, `monomind init upgrade` or `doctor --fix` moves the generated `.mcp.json` pin ([rules](../commands/mcp.md#generated-mcp-entries)) and `monomind init --force` re-pins the other platforms' configs (`monomind update` rewrites none of them).

### Explicit HTTP / WebSocket Transports

```bash
# Start HTTP transport server on port 8080 (default 3000)
monomind mcp start -t http --port 8080

# Start WebSocket transport server
monomind mcp start -t websocket --port 8081
```

> **Security Note:** Standard stdio invocation requires explicit `mcp` or `mcp start` argument. Auto-detection on empty args is disabled by default; pass `MONOMIND_MCP_AUTODETECT=1` to enable legacy non-interactive auto-detection.
