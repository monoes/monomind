<!-- monomind-block:gemini-md -->
# Monomind for Antigravity (agy) — v2.36.0

> Monomind extends agy with a codebase knowledge graph (Monograph), persistent
> cross-session memory, semantic Second Brain document search, and autonomous
> agent organisations. Monomind runs locally and keeps its state on this machine;
> agy itself sends your prompts and code (including any memory or Second Brain
> excerpts injected into them) to its model provider. See
> https://github.com/monoes/monomind/blob/main/doc/privacy.md

Behavioral rules live in `.agents/rules/monomind.md` and apply to every task.

## Status Bar

Antigravity CLI reads its `statusLine` setting from user-level
`~/.gemini/antigravity-cli/settings.json` (not project `.gemini/settings.json`).
To enable the Monomind status bar in `agy`, run `/statusline` pointing at this
project's `.gemini/helpers/statusline.sh` (or add it under `statusLine` in
`~/.gemini/antigravity-cli/settings.json`).

To check system health at any time:
```bash
node .gemini/helpers/statusline.cjs
```

## MCP Tools — Quick Reference

| Category | Key Tools |
|---|---|
| **Knowledge Graph** | `monograph_brief`, `monograph_query`, `monograph_impact`, `monograph_context` |
| **Memory** | `memory_kg_search`, `memory_pattern-store`, `memory_feedback`, `memory_kg_ingest` |
| **Documents** | `knowledge_search`, `knowledge_ingest` |
| **Orgs** | `task_create`, `task_status`, `system_status` |

## Org Runtime

Run autonomous background agent teams:
```bash
monomind org run <name> --task "..."   # start daemon
monomind org status                    # check all orgs
monomind org questions <name>          # pending human questions
monomind org answer <name> <q-id> "…" # answer an agent question
```

To run org roles on Antigravity (using your `agy` login), set `"runtime": "antigravity"` on the role in the org JSON. For a direct Google API key instead, set:
```json
{ "provider": { "kind": "vercel-api-key", "vendor": "google", "apiKeyEnv": "GOOGLE_GENERATIVE_AI_API_KEY" } }
```
<!-- /monomind-block:gemini-md -->
