---
name: monitoring:README
---

# Monitoring Commands

> **Deprecated:** The slash commands in this directory are deprecated and will be removed in a future release. Use `monomind status` or `monomind agent list` instead.

Commands for monitoring Monomind system health — agents, tasks, memory, and performance metrics.

## Available Commands

| Command | Description |
|---|---|
| `status` | Full system status (agents, tasks, memory, MCP) |
| `status agents` | Detailed agent table with uptime and success rate |
| `status tasks` | Detailed task table with progress and priority |
| `status memory` | Memory backend stats (SQLite + local embeddings; keyword fallback) |
| `agent metrics` | Agent performance metrics by type |
| `agent health` | Per-agent health check with optional watch mode |

## Quick Reference

```bash
# One-shot system snapshot
npx monomind status

# Live watch (refreshes every 2s)
npx monomind status --watch

# Health checks with pass/warn/fail
npx monomind status --health-check

# Detailed agent view
npx monomind status agents

# Agent performance metrics
npx monomind agent metrics
```

## Files

- [status.md](./status.md) — Full system status + watch mode + health checks
- [agents.md](./agents.md) — `status agents` subcommand
- [agent-metrics.md](./agent-metrics.md) — `agent metrics` by type

## MCP Tools

| Tool | Purpose |
|---|---|
| `mcp__monomind__agent_list` | All agents with metrics |
| `mcp__monomind__agent_status` | Specific agent status |
| `mcp__monomind__agent_health` | Agent health check |
| `mcp__monomind__memory_health` | Memory backend stats |
| `mcp__monomind__task_summary` | Task counts by status |
| `mcp__monomind__task_list` | All tasks with progress |
| `mcp__monomind__system_health` | Full system health |
| `mcp__monomind__system_metrics` | System performance metrics |
| `mcp__monomind__mcp_status` | MCP server status |

## See Also

- `doctor` — comprehensive diagnostics (`npx monomind doctor`)
- `hooks metrics` — learning and intelligence metrics
- `performance` — performance profiling commands
