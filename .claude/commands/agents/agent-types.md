---
name: agents:agent-types
description: "Deprecated: use monomind pick or monomind agent list instead. Guide to the core agent types in Monomind and how to list the rest."
---

# agent-types

> **Deprecated:** This slash command is deprecated and will be removed in a future release. Use `monomind pick` or `monomind agent list` instead.

`monomind init` installs <!-- doc-count:installed-agents -->20<!-- /doc-count:installed-agents --> agent definitions with the default selection (the core pack; `monomind packs add` adds more). The core ones are below.

## Core Development Agents
- `coder` - Implementation specialist
- `reviewer` - Code quality assurance
- `tester` - Test creation and validation
- `planner` - Strategic planning
- `researcher` - Information gathering

## Coordination Agents
- `coordinator` - Lead coordination
- `mesh-coordinator` - Peer-to-peer networks
- `collective-intelligence-coordinator` - Shared knowledge synthesis

## Specialized Agents
- `Backend Architect` - API and server design
- `Mobile App Builder` - Mobile (native and React Native) development
- `AI Engineer` - Machine learning
- `system-architect` - High-level design

These names are the Task `subagent_type` values. To choose one for a task, use the prompt's `[PICK]` line or `mcp__monomind__pick` (without MCP: `monomind pick -t "<task>"`).

For full list and details:
```bash
npx monomind agent list
```
