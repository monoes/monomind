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

The subsystem exposes these entry points. The MCP entry `monomind init` registers is `monomind mcp start`, which, with piped stdin and no further arguments, takes the stdio fast path in `bin/cli.js`. All stdio entry points share [`mcp-stdio-handler.ts → handleMCPMessage`](packages/@monomind/cli/src/mcp-stdio-handler.ts#handleMCPMessage), read `serverInfo.version` from `package.json`, and negotiate `protocolVersion` across `2025-11-25`, `2025-06-18`, `2025-03-26`, and `2024-11-05` (returning the client's requested version when supported, else `2025-11-25`):

| Entry Point | Location | Description & Behavior |
|---|---|---|
| **`monomind mcp start` fast path (registered by `init`)** | `bin/cli.js` ([`handleMessage`](packages/@monomind/cli/bin/cli.js#handleMessage)) | Taken when stdin is piped and the arguments are exactly `mcp` or `mcp start` (any flag goes to the full `mcp start` command instead). Negotiates `protocolVersion` (`2025-11-25` down to `2024-11-05`) and reports `serverInfo.version` from the package's `package.json`. |
| **Binary Stdio Server (`monomind-mcp`)** | `bin/mcp-server.js` ([`handleMessage`](packages/@monomind/cli/bin/mcp-server.js#handleMessage)) | Separate stdio loop for `claude mcp add monomind -- monomind-mcp`. Uses the same [`handleMCPMessage`](packages/@monomind/cli/src/mcp-stdio-handler.ts#handleMCPMessage) protocol negotiation and reads `serverInfo.version` from `package.json` ([`bin/mcp-server.js → VERSION`](packages/@monomind/cli/bin/mcp-server.js#VERSION)). The `@monoes/mcp` engine behind `mcp start -t http\|websocket` supports the same protocol list starting at `2025-11-25` ([`server-core.ts`](packages/@monomind/mcp/src/server-core.ts)). |
| **CLI Command Module (`monomind mcp`)** | `src/commands/mcp.ts` ([`mcpCommand`](packages/@monomind/cli/src/commands/mcp.ts#mcpCommand)) | Provides 10 CLI subcommands: `start`, `stop`, `status`, `health`, `restart`, `tools`, `toggle`, `exec`, `logs`, `verify` (run it after `claude mcp add` to confirm the server answers). A hidden `monoes-proxy` subcommand is an internal stdio-to-HTTP proxy that Claude Code spawns; you do not run it. |
| **Daemon Process Manager (`MCPServerManager`)** | `src/mcp-server.ts` ([`MCPServerManager`](packages/@monomind/cli/src/mcp-server.ts#MCPServerManager)) | Manages background MCP server processes, PID lifecycle (`~/.monomind/mcp.pid`), port binding, and background logging. |

---

## MCP Tool Categories & Modules

The CLI registers and exports domain tool modules under `packages/@monomind/cli/src/mcp-tools/` ([index.ts](packages/@monomind/cli/src/mcp-tools/index.ts)).

### Key Tool Categories

| Category | Source File | Tools Included |
|---|---|---|
| **Guidance** *(deprecated)* | [`guidance-tools.ts`](packages/@monomind/cli/src/mcp-tools/guidance-tools.ts) | `guidance_capabilities`, `guidance_recommend`, `guidance_discover`, `guidance_workflow`, `guidance_quickref` — deprecated; use `pick` and `monomind_tool_search` instead |
| **Monograph** | [`mcp-tools/monograph/`](packages/@monomind/cli/src/mcp-tools/monograph/) (`monograph-tools.ts` is now a re-export shim, not the source) | `monograph_query`, `monograph_brief`, `monograph_impact`, `monograph_context` (advertised by default), `monograph_build`, `monograph_suggest`, `monograph_neighbors`, and 40 more — see [Monograph concept doc](../concepts/monograph.md) for the full 20-default/27-advanced-gated breakdown |
| **Memory** | [`memory-tools.ts`](packages/@monomind/cli/src/mcp-tools/memory-tools.ts) | `memory_core_patch`, `memory_pattern-search`, `memory_pattern-store`, `memory_feedback`, `memory_kg_ingest`, `memory_kg_search` |
| **Second Brain** | [`knowledge-tools.ts`](packages/@monomind/cli/src/mcp-tools/knowledge-tools.ts) | `knowledge_ingest`, `knowledge_search`, `knowledge_remove` |
| **Pick** | [`pick-tools.ts`](packages/@monomind/cli/src/mcp-tools/pick-tools.ts) | `pick` — best agents and skills for a task, the same JSON as `monomind pick --json` plus a one-line `summary`; input `{ task, kind?: agents\|skills\|both, categories?, top?: 1-20 }`. In the lean roster, so advertised by default. `hooks_route`, `hooks_pre-task`, `hooks_explain` and `guidance_recommend` rank through the same picker; `hooks_route_semantic` asks it before embeddings (see [Routing](./routing.md); what it ranks: [Agents & Skills](./agents-and-skills.md)) |
| **Org skills** | [`org-skill-tools.ts`](packages/@monomind/cli/src/mcp-tools/org-skill-tools.ts) | `org_skill_show` — read one Org-library skill, the `invoke` of every `source: "org"` skill `pick` returns (`mcp__monomind__org_skill_show {"name":"<name>"}`); input `{ name }` (a skill name, `^[a-z0-9][a-z0-9-]{0,63}$`), returns `{ name, description, tags, tools, origin, body, files }` or `{ error }`. Local and read-only; a catalog skill is served only while its entry is active for `org` and its package verifies. Advertised by default in the lean roster |
| **Monomind Tool Index** | [`monomind-tools.ts`](packages/@monomind/cli/src/mcp-tools/monomind-tools.ts) | `monomind_tool_search` |
| **Tasks & System** | [`task-tools.ts`](packages/@monomind/cli/src/mcp-tools/task-tools.ts), [`system-tools.ts`](packages/@monomind/cli/src/mcp-tools/system-tools.ts) | `task_create`, `task_status`, `system_status` |
| **Browser & Terminal** *(deprecated)* | [`browser-tools.ts`](packages/@monomind/cli/src/mcp-tools/browser-tools.ts), [`terminal-tools.ts`](packages/@monomind/cli/src/mcp-tools/terminal-tools.ts) | `browser_open`, `browser_snapshot`, `browser_click`, `browser_fill`, terminal execution — deprecated; use `monomind browse` CLI for browser automation and the host agent's native shell tool for terminal commands |

> **Deprecated MCP tool families** ([`mcp-deprecations.ts`](packages/@monomind/cli/src/mcp-deprecations.ts)): the `claims_*`, `browser_*`, `terminal_*`, `guidance_*`, `config_*`, `quality_prioritize_gaps`, `github_*`, and `performance_*` MCP tools are deprecated and scheduled for removal in a future release. Their descriptions carry a `Deprecated:` notice naming what to use instead (or stating there is no replacement), and invoking one logs a one-line warning on `stderr` once per process without altering JSON or MCP `stdout`. `quality_detect_secrets` is **not** deprecated.

### Default Advertised Roster

`tools/list` advertises a lean <!-- doc-count:mcp-tools-default -->16<!-- /doc-count:mcp-tools-default -->-tool roster by default ([`mcp-client-roster.ts`](packages/@monomind/cli/src/mcp-client-roster.ts), `LEAN_ADVERTISED_TOOLS`), about 3k tokens of schema:

- **Monograph:** `monograph_query`, `monograph_brief`, `monograph_impact`, `monograph_context`
- **Picking and discovery:** `pick`, `monomind_tool_search`
- **Called by the shipped instructions and hooks:** `org_skill_show` (the `[PICK]` line and the mastermind commands), `knowledge_search`, `knowledge_ingest`, `knowledge_remove` (the generated CLAUDE.md Second Brain section and the prompt hint), `memory_core_patch`, `memory_kg_search`, `memory_kg_ingest`, `memory_feedback`, `memory_pattern-store`, `memory_pattern-search` (the Memory Loop, cross-host project core memory, and the Stop-hook session distil request). Claude Code can call only what `tools/list` offers, so a tool the shipped text names has to be in this list; `mcp-roster-instructions.test.ts` fails when one is not.

On 30 real localisation tasks the earlier 22-tool default cost 25k to 27k more tokens per trial than the six graph, pick and discovery tools, with no accuracy gain (the report measured six; the roster also keeps the tools the shipped instructions call) ([the December report](../reports/graph-agent-eval-2026-12.md), #892).

Every other tool is still registered, and the server answers a `tools/call` for it by name. That covers `monograph_build`, `monograph_suggest`, `monograph_neighbors` and `monograph_detect_changes`; the `monodesign_*` tools and the other `memory_*` tools; and the `agent_*`, `task_*`, `session_*`, `config_*`, `system_*`, `guidance_*` and `hooks_*` state-file tools and `mcp_status`. They are not in `tools/list`, though, and the server never sends `notifications/tools/list_changed`, so a host that offers the model only the listed tools (Claude Code does) cannot call them. `monomind_tool_search` finds one and returns its schema; to run it, use `monomind mcp exec -t <tool>` ([`mcp-tool-commands.ts`](packages/@monomind/cli/src/commands/mcp-tool-commands.ts)), send the JSON-RPC `tools/call` yourself, or advertise more with one of the switches below. The 27 advanced graph tools (`monograph_shortest_path`, `monograph_community`, `monograph_cypher` and others) exist only when `MONOMIND_MCP_FULL=1` or `MONOGRAPH_MCP_ADVANCED=1` is set, on the server or in front of `mcp exec`.

Switches, all read when the server starts:

| Variable | Effect |
|---|---|
| `MONOMIND_MCP_PROFILE=core` | The <!-- doc-count:mcp-tools-core -->23<!-- /doc-count:mcp-tools-core --> tools advertised before #892: the lean tools above plus `monograph_build`, `monograph_suggest`, `monograph_neighbors`, `monograph_detect_changes`, `org_skill_show`, `knowledge_search`, `knowledge_ingest`, `knowledge_remove`, `monodesign_detect`, `monodesign_fix`, `monodesign_palette`, `memory_pattern-store`, `memory_feedback`, `memory_kg_ingest`, `memory_kg_search`, `memory_kg_stats`. Use it to get the earlier default back, with `monodesign_*`, `memory_kg_stats` and the four graph tools too. |
| `MONOMIND_MCP_FULL=1` or `MONOMIND_MCP_PROFILE=full` | The whole registry (<!-- doc-count:mcp-tools-full -->232<!-- /doc-count:mcp-tools-full --> tools, about 100 KB). `MONOMIND_MCP_FULL=1` wins over `MONOMIND_MCP_PROFILE`. |
| `MONOGRAPH_MCP_ADVANCED=1` | Every `monograph_*` tool beside the active roster. |
| `MONOMIND_MCP_PROFILE=lean` | The default; an unrecognised value also gives the default. |
| `MONOMIND_MCP_TOOLSETS=<list>` | Composable toolsets to advertise (comma-separated: `graph,memory,knowledge,orgs,mesh,pick,design,browser,github,security,all`, plus `query-script`/`codemode`); also available as `--toolsets <list>` on `monomind mcp start`. |
| `MONOMIND_MCP_READ_ONLY=1` | Advertises only read-only tools (`annotations.readOnlyHint === true`) and blocks mutating `tools/call` requests; also available as `--read-only` on `monomind mcp start`. |
| `MONOMIND_MCP_QUERY_SCRIPT=1` | Registers the opt-in read-only `monomind_query_script` tool (also enabled by including `query-script` or `codemode` in `MONOMIND_MCP_TOOLSETS`), which runs a short JS query snippet in a disposable child process (no fs/network access, empty env, 2 s timeout, 4 KB output cap) with typed read-only helpers over Monograph, Second Brain, and Memory KG. |

Tools carry MCP annotations (`readOnlyHint`, etc.), key graph and query tools declare `outputSchema` and return `structuredContent` alongside text, and interactive confirmation prompts use capability-gated MCP elicitation when the connected client advertises support. The stdio server also sends concise `instructions` in `initialize` and `server/discover` results, forwards tool `_meta` in `tools/list`, and marks `monograph_brief`, `monograph_impact`, and `pick` with `anthropic/alwaysLoad`.

### Token cost by profile

Every advertised tool's schema is sent to the model at the start of each session, so the roster size is a fixed token cost.

| Profile | Tools advertised | Approximate cost | How to select |
|---|---|---|---|
| Lean (default) | <!-- doc-count:mcp-tools-default -->16<!-- /doc-count:mcp-tools-default --> | about 3k tokens; code-graph navigation, `pick`, `monomind_tool_search` and the tools the shipped instructions call | nothing to set |
| Core | <!-- doc-count:mcp-tools-core -->23<!-- /doc-count:mcp-tools-core --> | about 4k tokens | `MONOMIND_MCP_PROFILE=core` |
| Full | <!-- doc-count:mcp-tools-full -->232<!-- /doc-count:mcp-tools-full --> | about 26k tokens | `MONOMIND_MCP_FULL=1` |

`monomind init` keeps the default profile. To pick another, add the variable to the server entry's `env` in `.mcp.json`:

```json
{
  "mcpServers": {
    "monomind": {
      "command": "npx",
      "args": ["-y", "monomind@<version>", "mcp", "start"],
      "env": { "MONOMIND_MCP_PROFILE": "core" }
    }
  }
}
```

With the Claude Code CLI, `claude mcp add monomind -e MONOMIND_MCP_PROFILE=core -- npx -y monomind@<version> mcp start` does the same. `monomind init --force` keeps an `env` value you set. Existing projects that relied on the Memory Loop or Second Brain tools being in the tool list should set `MONOMIND_MCP_PROFILE=core`.

---

## Guidance Tools (`guidance_*`, deprecated)

> **Deprecated:** The `guidance_*` MCP tools are deprecated and scheduled for removal in a future release. Use `pick` and `monomind_tool_search` instead.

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

**Purge confirmation over HTTP / WebSocket:** Calling `knowledge_remove` with `purge: true` over the HTTP or WebSocket transport requires a two-step confirmation. The first call deletes nothing and returns `requiresConfirmation: true` together with a one-time `confirm` code held in the server's memory for five minutes and bound to that exact document, scope, and project. Repeating the identical `knowledge_remove` call with `confirm` set to that code deletes and compacts the document; a wrong, expired, reused, or differently bound code deletes nothing and returns a new code. Over stdio, `knowledge_remove` with `purge: true` uses MCP Form Mode elicitation (or returns the CLI fallback when the client does not advertise elicitation).

> **Security Note:** Standard stdio invocation requires explicit `mcp` or `mcp start` argument. Auto-detection on empty args is disabled by default; pass `MONOMIND_MCP_AUTODETECT=1` to enable legacy non-interactive auto-detection.
