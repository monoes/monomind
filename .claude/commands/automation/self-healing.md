---
name: automation:self-healing
description: "Deprecated: use monomind pick, /mastermind:do, or monomind org run instead. Automatically detect and recover from errors without interrupting your flow."
---

# Self-Healing Workflows

> **Deprecated:** This slash command is deprecated and will be removed in a future release. Use `monomind pick`, `/mastermind:do`, or `monomind org run` instead.

## Purpose
Automatically detect and recover from errors without interrupting your flow.

## Self-Healing Features

### 1. Error Detection
Monitors for:
- Failed commands
- Syntax errors
- Missing dependencies
- Broken tests

### 2. Automatic Recovery

**Missing Dependencies:**
```
Error: Cannot find module 'express'
→ Automatically runs: npm install express
→ Retries original command
```

**Syntax Errors:**
```
Error: Unexpected token
→ Analyzes error location
→ Suggests fix through analyzer agent
→ Applies fix with confirmation
```

**Test Failures:**
```
Test failed: "user authentication"
→ Spawns debugger agent
→ Analyzes failure cause
→ Implements fix
→ Re-runs tests
```

### 3. Learning from Failures
Each recovery improves future prevention:
- Patterns saved to knowledge base
- Similar errors prevented proactively
- Recovery strategies optimized

**Pattern Storage:**
```javascript
// Store error patterns
mcp__monomind__memory_pattern-store({
  pattern: JSON.stringify(errorData),
  type: "error-recovery"
})

// Analyze patterns
mcp__monomind__hooks_intelligence_pattern-search({
  query: "error-recovery success"
})
```

## Self-Healing Integration

### MCP Tool Coordination
```javascript
// Spawn recovery agents
mcp__monomind__agent_spawn({
  "agentType": "monitor",
  "agentId": "error-monitor"
})

// Orchestrate recovery
mcp__monomind__task_create({
  description: "recover from error",
  type: "bugfix",
  priority: "critical"
})
```

### Fallback Hook Configuration
```json
{
  "PostToolUse": [{
    "matcher": "^Bash$",
    "command": "npx monomind hooks post-command --command \"$TOOL_INPUT_command\" --success \"$TOOL_SUCCESS\""
  }]
}
```

## Benefits
- Resilient workflows
- Automatic recovery
- Learns from errors
- Saves debugging time