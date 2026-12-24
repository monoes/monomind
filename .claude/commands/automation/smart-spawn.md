---
name: automation:smart-spawn
description: "Deprecated: use monomind pick, /mastermind:do, or monomind org run instead. Automatically spawn agents at the start of a task using the hooks pre-task system."
---

# smart-spawn

> **Deprecated:** This slash command is deprecated and will be removed in a future release. Use `monomind pick`, `/mastermind:do`, or `monomind org run` instead.

Automatically spawn agents at the start of a task using the hooks pre-task system.

## Usage

```bash
npx monomind hooks pre-task --description "<task>" --auto-spawn
```

## Options

- `--description, -d <text>` - Task description (used for agent selection)
- `--auto-spawn` - Enable automatic agent spawning based on task analysis
- `--id, -i <id>` - Task ID

## Examples

### Auto-spawn agents for a task

```bash
npx monomind hooks pre-task --description "Implement OAuth with Google" --auto-spawn
```

### Route + spawn in one step

```bash
npx monomind hooks route --task "Build REST API"
npx monomind hooks explain --task "Build REST API"   # why that agent was picked
npx monomind hooks pre-task --description "Build REST API" --auto-spawn
```

## How It Works

The `pre-task` hook analyzes the task description and automatically selects and spawns the right agents:

- **Simple tasks** (`Fix typo`) → single coordinator agent
- **Complex tasks** (`Implement OAuth`) → Architect + Coder + Tester + Researcher
- **Parallel tasks** → mesh topology with load-balanced workers

## Integration with Claude Code

```javascript
// Spawn the appropriate agent type
mcp__monomind__agent_spawn({
  agentType: "coder",
  agentId: "task-handler"
})
```

## See Also

- `auto-agent` — spawn agents manually with explicit type/task
- `workflow-select` — run a predefined workflow template
- `hooks pre-task` — full pre-task hook reference
