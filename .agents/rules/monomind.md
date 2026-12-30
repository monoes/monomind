---
trigger: always_on
description: Monomind workflow rules for Antigravity (Monograph, memory, mesh, Second Brain)
---

# Monomind Workflow Rules for Antigravity

## Knowledge Graph (Monograph)

- Use `mcp__monomind__monograph_impact` for callers and tests to run; grep is fine for locating text.
- `mcp__monomind__monograph_brief` with a task description gives the entry points to start from.

## Memory

- `mcp__monomind__memory_kg_search` recalls decisions and facts from earlier sessions.
- After a helpful search, send the result IDs to `mcp__monomind__memory_feedback`.
- At session end, distill durable insights with `mcp__monomind__memory_kg_ingest`.

## Mesh

- Other agents on this host can message this one: call `mesh_inbox` at the start of each task; `mesh_who` lists them, `mesh_send` answers.

## Documents (Second Brain)

- User specs, handbooks, and notes are indexed locally.
- Use `mcp__monomind__knowledge_search` to retrieve them semantically.
- Results labeled `[global]` come from the user's personal cross-project brain.

## Statusline

- Antigravity CLI configures its status bar in user-level `~/.gemini/antigravity-cli/settings.json` (or via `/statusline`).
- Point it at `.gemini/helpers/statusline.sh` → `.gemini/helpers/statusline.cjs`, or run `node .gemini/helpers/statusline.cjs` in the terminal.
