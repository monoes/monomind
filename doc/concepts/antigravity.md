# Antigravity (agy)

> Monomind supports Google's [Antigravity](https://antigravity.google) CLI (`agy`) alongside Claude Code, OpenCode, Kimi Code, and Codex. `monomind init` sets up the coding systems it finds installed; `monomind init --target antigravity` initializes only Antigravity.

---

## Quickstart

```bash
npm install -g monomind
cd your-project
monomind init                   # initializes the coding systems it finds installed
monomind init --target antigravity # initializes only Antigravity
```

Open the project in Antigravity. agy reads `GEMINI.md` (its `CLAUDE.md` equivalent) and `.agents/rules/monomind.md`; configure the monomind status bar in user-level `~/.gemini/antigravity-cli/settings.json` (or via `/statusline`). `init` writes the monomind MCP server (knowledge graph, memory, picking and design tools) only to `.mcp.json`, Claude Code's project file; it writes no Antigravity MCP config. Register the server in Antigravity's own MCP configuration: its docs name a workspace `.agents/mcp_config.json` (global: `~/.gemini/config/mcp_config.json`) with an `mcpServers` map. Copy the `command` and `args` of the `monomind` entry from `.mcp.json`, which pin the version that ran `init`.

`monomind doctor --fix` confirms health.

---

## What you get

| Capability | How it shows up in agy |
|---|---|
| **Instructions** | `GEMINI.md` — behavioral rules (graph-first navigation, memory loop, security rules) plus the MCP quick reference. Written by `generateGeminiMd` inside a managed `<!-- monomind-block:gemini-md -->` block, the same edit-preserving merge `CLAUDE.md`/`AGENTS.md` use: your text outside the block is kept, `--force` refreshes only monomind's block. |
| **Workflow rules** | `.agents/rules/monomind.md` — the Monograph/memory/documents rules with YAML frontmatter (`trigger: always_on`) required by agy. |
| **Status bar** | `.gemini/helpers/statusline.sh` → `.gemini/helpers/statusline.cjs`. Antigravity CLI reads `statusLine` from user-level `~/.gemini/antigravity-cli/settings.json` (not project `.gemini/settings.json`); enable it via `/statusline` or run `node .gemini/helpers/statusline.cjs` directly. |
| **Helpers** | When Antigravity is selected (by default when it is detected, and always under `--target all`), the full `.claude/helpers/` tree is mirrored to `.gemini/helpers/` so the statusline resolves the same scripts Claude Code uses. No other platform reads this copy, so `init` without Antigravity does not write it (an existing copy is left in place). `--target antigravity` alone installs no Claude helpers, so this copy is then the only one. `init upgrade` refreshes this copy the same way it refreshes `.claude/helpers`, and `doctor` warns when it is stale. |
| **MCP server + tools** | Same stdio server as every other target (`monomind mcp start` through npx, pinned to the version that ran `init`), written to `.mcp.json` only; register it in Antigravity's MCP config yourself (see Quickstart) — <!-- doc-count:mcp-tools-default -->16<!-- /doc-count:mcp-tools-default --> tools by default (<!-- doc-count:mcp-tools-core -->23<!-- /doc-count:mcp-tools-core --> with `MONOMIND_MCP_PROFILE=core`, <!-- doc-count:mcp-tools-full -->232<!-- /doc-count:mcp-tools-full --> with `MONOMIND_MCP_FULL=1`): `monograph_query`, `memory_kg_search`, … |
| **Global statusline** | Not written. `init` is project-scoped: it does not touch `~/.gemini/antigravity-cli/`, even when that directory exists. |

---

## Org runtime — running roles on Gemini

Autonomous orgs (`monomind org run`) execute roles through the Claude Agent SDK by default. To run a role on Gemini, either set `"runtime": "antigravity"` on the role (or the org), which drives the `agy` CLI, or call Gemini models directly through the Vercel AI SDK runner:

```json
{ "provider": { "kind": "vercel-api-key", "vendor": "google", "apiKeyEnv": "GEMINI_API_KEY" } }
```

`provider.kind: "gemini"` is deprecated: it only sets `GEMINI_API_KEY` for the session, no runtime reads it, and the role still runs on Claude (`org run` prints a warning at start). Credentials are never stored in org JSON, only env var names. For isolated `antigravity` roles in sections orgs (which run with a private `HOME`), set `adapter_config.agy_home`, `run_config.agy_home`, or `MONOMIND_AGY_HOME` to a dedicated agy home directory (outside `$HOME` and the repo) so only the allowlisted OAuth token and minimal settings files are copied (mode `0600`, never symlinked) into the role's private `HOME`. See [org-runtime](./org-runtime.md).

---

## How isolation works

- agy reads `.gemini/` and `GEMINI.md`; Claude Code reads `.claude/`; opencode reads `opencode.json` + `.opencode/`; Kimi Code reads `.kimi-code/`. Each target also gets `.claude/skills/`, the copy the other platforms' skill directories are made from.
- `monomind init` emits agy output when Antigravity is detected (`gemini`, `agy` or `antigravity` on your `PATH`, or `~/.gemini` / `~/.antigravity`). Use `--target antigravity` for Antigravity only; `--target claude` for Claude only. `--skip-claude` remains the legacy runtime-only mode.
- The statusline wrapper delegates to `.gemini/helpers/statusline.cjs`, falling back to `.claude/helpers/statusline.cjs` — one implementation, two entry points.

The agy target follows the same additive pattern as the other adapters in this family (the agy generator is the oldest; opencode and kimi were modeled on it).
