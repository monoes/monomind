---
name: automation:session-memory
description: "Deprecated: use monomind pick, /mastermind:do, or monomind org run instead. Maintain context and learnings across Claude Code sessions for continuous improvement."
---

# Cross-Session Memory

> **Deprecated:** This slash command is deprecated and will be removed in a future release. Use `monomind pick`, `/mastermind:do`, or `monomind org run` instead.

## Purpose
Maintain context and learnings across Claude Code sessions for continuous improvement.

## Memory Features

### 1. Automatic State Persistence
At session end, automatically saves:
- Active agents and specializations
- Task history and patterns
- Performance metrics
- A session summary record (tasks completed, patterns learned) in the SQLite memory store
- Knowledge base updates

### 2. Session Restoration
```javascript
// Restore a named session
mcp__monomind__session_restore({
  sessionId: "sess-123"
})
```

**Fallback with npx:**
```bash
npx monomind hooks session-restore --session-id "sess-123"
```

### 3. Memory Types

**Project Memory:**
- File relationships
- Common edit patterns
- Testing approaches
- Build configurations

**Agent Memory:**
- Specialization levels
- Task success rates
- Optimization strategies
- Error patterns

**Performance Memory:**
- Bottleneck history
- Optimization results
- Token usage patterns
- Efficiency trends

### 4. Privacy & Control
```javascript
// Check memory stats
mcp__monomind__memory_health({})
```

**Manual control:**
```bash
# List saved sessions
npx monomind session list
```

## Benefits
- Contextual awareness
- Cumulative learning
- Faster task completion
- Personalized optimization