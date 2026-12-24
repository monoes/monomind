---
name: hooks:post-task
description: "Deprecated: use the hooks-automation skill or monomind hooks / monomind init hooks CLI instead. Record a task outcome against its routed agent."
---

# hooks post-task

> **Deprecated:** This slash command is deprecated and will be removed in a future release. Use the `hooks-automation` skill, `monomind init hooks`, or the `monomind hooks` CLI instead.

Record a task outcome against its routed agent.

## Usage

```bash
npx monomind hooks post-task [options]
```

## Options

| Flag | Short | Type | Required | Description |
|---|---|---|---|---|
| `--task-id` | `-i` | string | yes | Task identifier (or pass it as the first positional argument) |
| `--success` | `-s` | boolean | no | Whether task succeeded (default: true) |
| `--duration` | `-d` | number | no | Task duration in milliseconds |
| `--outcome` | `-o` | string | no | Outcome description |
| `--route-id` | `-r` | string | no | Route ID from a prior `hooks route` call (joins recommendation to outcome) |
| `--format` | — | string | no | Output format: `json` |

The CLI takes no quality score or agent name; to record those, call the MCP tool `hooks_post-task` (see [MCP Tool](#mcp-tool)), which accepts `quality` and `agent`.

## Examples

```bash
# Record successful completion
npx monomind hooks post-task -i task-123 --success true

# Record failed task with an outcome description
npx monomind hooks post-task -i task-456 --success false -o "Build failed"

# Join the outcome to a prior routing recommendation
npx monomind hooks post-task -i task-789 --success true -r <route-id>

# JSON output
npx monomind hooks post-task -i task-123 --success true --format json
```

## Output

- Whether the feedback record was written, and which store took it
- Whether the routing outcome was saved

## MCP Tool

```javascript
mcp__monomind__hooks_post-task({
  taskId: "task-123",
  success: true,
  quality: 0.95,
  agent: "coder"
})
```

## See Also

- `hooks pre-task` — register task start
- `hooks metrics` — view recorded routing/outcome metrics
