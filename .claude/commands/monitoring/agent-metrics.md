---
name: monitoring:agent-metrics
description: "Deprecated: use monomind status or monomind agent list instead. Show agent performance metrics — tasks completed, success rate, and memory vectors by agent type."
---

# agent metrics

> **Deprecated:** This slash command is deprecated and will be removed in a future release. Use `monomind status` or `monomind agent list` instead.

Show agent performance metrics — tasks completed, success rate, and memory vectors by agent type.

## Usage

```bash
npx monomind agent metrics [--format json]
```

It always reports all agents; there is no time-period or per-agent filter.

## Options

| Flag | Short | Type | Default | Description |
|---|---|---|---|---|
| `--format` | — | string | — | Output format: `json` |

## Examples

```bash
# All agents
npx monomind agent metrics

# JSON output
npx monomind agent metrics --format json
```

## Output Sections

**Summary table** — total agents, active agents, tasks completed, average success rate, memory vector count

**By Agent Type table** — per-type breakdown: count, tasks completed, success rate

**Memory** — vector count and search backend (HNSW-indexed once vectors exist)

## Data Source

Metrics are read from the agent store (`agents/store.json` under the monomind data root) and the memory backend's entry count. If no agents have been spawned yet, the output will note this with a suggestion to run `agent spawn`.

## MCP Tool

```javascript
mcp__monomind__agent_status({ agentId: "agent-001" })
```

## See Also

- `status agents` — live agent status table
- `agent health` — per-agent health check with `--watch` mode
- `agent list` — list all agents
