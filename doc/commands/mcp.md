# MCP Command Reference (`monomind mcp`)

> Reference for `monomind mcp` CLI subcommands and background process management.
> Core engine: `@monoes/mcp`. The CLI version is whatever `monomind --version` prints.

---

## Overview

The `monomind mcp` command suite manages local Model Context Protocol (MCP) servers, background daemon lifecycle, tool inspection, and interactive tool execution.

Defined in `packages/@monomind/cli/src/commands/mcp.ts` ([packages/@monomind/cli/src/commands/mcp.ts](packages/@monomind/cli/src/commands/mcp.ts)).

---

## Subcommands (11)

| Subcommand | Usage | Description |
|---|---|---|
| `start` | `monomind mcp start [-t stdio\|http\|websocket] [-p <port>] [--host <host>] [--tools <list\|all>] [--toolsets <list>] [--read-only] [-d] [-f]` | Start the MCP server. Default transport is `stdio`; `--port` defaults to `3000` and `--host` to `localhost`. `--tools <a,b>` exposes only the named tools (listed and callable, non-core ones included); an unknown name is an error. `--toolsets <list>` selects composable toolsets (comma-separated: `graph,memory,knowledge,orgs,mesh,pick,design,browser,github,security,all`, also via `MONOMIND_MCP_TOOLSETS`). `--read-only` (or `MONOMIND_MCP_READ_ONLY=1`) advertises only read-only tools and blocks mutating tool calls. `-d, --daemon` runs it in the background and waits for it to publish its PID; `-f, --force` kills this project's existing HTTP/WebSocket server first. A `stdio` start never stops another server: each stdio server belongs to the client that spawned it. `initialize` answers the client's protocol version when supported (`2025-11-25`, `2025-06-18`, `2025-03-26`, `2024-11-05`), else the newest, on every transport. |
| `stop` | `monomind mcp stop [-f] [--pid <pid>]` | Stop this project's MCP server (managed by `MCPServerManager`, [`src/mcp-server.ts`](packages/@monomind/cli/src/mcp-server.ts)). Every server publishes its own record, `~/.monomind/mcp-servers/<pid>.pid` plus a `.json` naming its project directory, so `stop` only picks a server started for the current directory; with several, it refuses and asks for `--pid`. A server an older version recorded in `~/.monomind/mcp.pid` still counts when its working directory is this project (Linux), and `--pid` stops it otherwise. It signals a PID only when that process's command line is a monomind MCP server. `-f` skips the graceful shutdown. |
| `status` | `monomind mcp status` | Display this project's server: running status, PID, port, active connections, and transport type, then the other MCP servers of this user (PID, transport, project). `--format json` adds them as `servers`. |
| `health` | `monomind mcp health` | Run health checks across core protocol handlers and tool registries. Exits 1 when no server is running. |
| `restart` | `monomind mcp restart [-f]` | Restart the background MCP server process; `-f` skips the graceful shutdown. |
| `tools` | `monomind mcp tools [-c <category>] [--enabled]` | List the advertised MCP tools: the <!-- doc-count:mcp-tools-default -->16<!-- /doc-count:mcp-tools-default -->-tool default roster (<!-- doc-count:mcp-tools-core -->23<!-- /doc-count:mcp-tools-core --> with `MONOMIND_MCP_PROFILE=core`), or every registered tool with `MONOMIND_MCP_FULL=1` (see [Default Advertised Roster](../concepts/mcp-server.md#default-advertised-roster)). Hidden tools stay callable through `exec`. `--format json` prints the list as JSON. |
| `toggle` | `monomind mcp toggle --disable <tool,tool> \| --enable <tool,tool>` | Disable or re-enable tools by name (comma-separated). The disabled list is saved to `.monomind/mcp-disabled-tools.json` in the working directory. A disabled tool is rejected at once by direct CLI calls; a running `mcp start` server must be restarted to stop advertising it. |
| `exec` | `monomind mcp exec -t <tool_name> [-p '<json>']` | Execute an MCP tool in-process, for testing tool calls locally. The tool name can also be the first positional argument. |
| `logs` | `monomind mcp logs [-n <lines>] [-f] [--level debug\|info\|warn\|error]` | Show an MCP server log: the first of `.monomind/logs/mcp-server.log`, `.monomind/logs/daemon.log` and `.monomind/mcp.log` in the working directory that exists and is at most 10 MB. It does not read `~/.monomind/mcp.log`, where `mcp start -d` writes, unless you run it from your home directory. `-n` defaults to 20; `-f` follows the log; `--level` filters by log level. |
| `verify` | `monomind mcp verify` | Check that the tool registry answers, that a built-in tool (`system_info`) resolves, and the `claude mcp` registration. Run it after `claude mcp add monomind ...`. Exits 1 if any check fails. |
| `monoes-proxy` | internal | stdio-to-HTTP proxy for the monoes.me MCP server. Claude Code spawns it from the `.mcp.json` entry that `init` and the dashboard write; you do not run it yourself. |

`doctor -c mcp` starts the configured server and checks that it answers `initialize`; the full `doctor` run uses a registry-only check that starts nothing. `doctor -c mcp-running` ("MCP Server Version") warns when a running monomind MCP server for this project predates the installed CLI, so tools the hooks suggest (such as `org_skill_show`) may be missing; restart Claude Code or reconnect monomind in `/mcp` to load the current server.

---

## Generated MCP Entries

`init` pins the MCP entries it generates (`.mcp.json`, Codex, OpenCode, Kimi Code, Antigravity) to the monomind version that ran it: `npx -y --package=@monoes/monomindcli@<version> monomind mcp start`. A floating `@latest` re-resolves the npm dist-tag on every start (3–4 s), can hang on a cold npx cache, and can change version mid-session. Pass `--pin latest` (or `--no-pin`) to keep `monomind@latest`, or `--pin <version>` for another version. After upgrading monomind, `init upgrade`, a re-run of `init` and `doctor --fix` move the pin in `.mcp.json` forward, but only in the exact entry monomind generates: `latest`, an edited or custom command, other servers and a version you named with `--pin <version>` are left alone, and `doctor` ("MCP Pin") warns while the registered version differs from the CLI's. The other platforms' configs are re-pinned by `monomind init --force` (`monomind update` rewrites none of them).

---

## Three Server Entry Points

When starting or interfacing with MCP, three distinct entry points are utilized:

1. **`bin/mcp-server.js`** ([packages/@monomind/cli/bin/mcp-server.js](packages/@monomind/cli/bin/mcp-server.js)): Binary stdio stream entry point used by Claude Code or IDE integrations (`monomind-mcp`). Its `initialize` reports `serverInfo.version` from `package.json`, as every entry point does.
2. **`src/commands/mcp.ts`** ([packages/@monomind/cli/src/commands/mcp.ts](packages/@monomind/cli/src/commands/mcp.ts)): CLI command entry point handling the subcommands detailed above.
3. **`src/mcp-server.ts`** ([packages/@monomind/cli/src/mcp-server.ts](packages/@monomind/cli/src/mcp-server.ts)): PID manager and server daemon lifecycle manager (`~/.monomind/mcp-servers/<pid>.pid`).

---

## Guidance Tools (`guidance_*`, deprecated)

> **Deprecated:** The `guidance_*` MCP tools are deprecated and scheduled for removal in a future release. Use `pick` and `monomind_tool_search` instead.

The `mcp` subsystem registers guidance tools in [`src/mcp-tools/guidance-tools.ts`](packages/@monomind/cli/src/mcp-tools/guidance-tools.ts):

- `guidance_capabilities`
- `guidance_recommend`
- `guidance_discover`
- `guidance_workflow`
- `guidance_quickref`

Inspect guidance tool schemas via CLI:
```bash
monomind mcp exec guidance_capabilities
```
