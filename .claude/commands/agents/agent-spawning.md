---
name: agents:agent-spawning
description: "Deprecated: use monomind pick or monomind agent list instead. Guide to spawning agents with Claude Code's Task tool."
---

# agent-spawning

> **Deprecated:** This slash command is deprecated and will be removed in a future release. Use `monomind pick` or `monomind agent list` instead.

Guide to spawning agents with Claude Code's Task tool.

## Using Claude Code's Task Tool

Use Claude Code's Task tool for actual agent execution (MCP only records the agent):

```javascript
// Spawn ALL agents in ONE message
Task("Researcher", "Analyze requirements...", "researcher")
Task("Coder", "Implement features...", "coder")
Task("Tester", "Create tests...", "tester")
```

## MCP Coordination Setup (Optional)

MCP tools are ONLY for coordination:
```javascript
mcp__monomind__agent_spawn { agentType: "researcher" }
```

## Best Practices
1. Always spawn agents concurrently
2. Use Task tool for execution
3. MCP only for coordination
4. Batch all operations
