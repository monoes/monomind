---
name: automation:smart-agents
description: "Deprecated: use monomind pick, /mastermind:do, or monomind org run instead. Automatically spawn the right agents at the right time without manual intervention."
---

# Smart Agent Auto-Spawning

> **Deprecated:** This slash command is deprecated and will be removed in a future release. Use `monomind pick`, `/mastermind:do`, or `monomind org run` instead.

## Purpose
Automatically spawn the right agents at the right time without manual intervention.

## Auto-Spawning Triggers

### 1. File Type Detection
When editing files, agents auto-spawn:
- **JavaScript/TypeScript**: Coder agent
- **Markdown**: Researcher agent
- **JSON/YAML**: Analyst agent
- **Multiple files**: Coordinator agent

### 2. Task Complexity
```
Simple task: "Fix typo"
→ Single coordinator agent

Complex task: "Implement OAuth with Google"
→ Architect + Coder + Tester + Researcher
```

### 3. Dynamic Scaling
The system monitors workload and spawns additional agents when:
- Task queue grows
- Complexity increases
- Parallel opportunities exist

**Status Monitoring:**
```javascript
// Monitor agent status and health
mcp__monomind__agent_status({
  agentId: "agent-123"
})
mcp__monomind__agent_health({
  agentId: "agent-123"
})
```

## Configuration

### MCP Tool Integration
Uses Monomind MCP tools for agent coordination:
```javascript
// Spawn agents based on file type
mcp__monomind__agent_spawn({
  "agentType": "coder",
  "agentId": "javascript-handler"
})
```

### Fallback Configuration
If MCP tools are unavailable:
```bash
npx monomind hooks pre-task --description "<task>" --auto-spawn
```

## Benefits
- Zero manual agent management
- Perfect agent selection
- Dynamic scaling
- Resource efficiency