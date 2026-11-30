/**
 * GEMINI.md Generator
 * Generates Antigravity (agy) configuration and rules for Monomind integration.
 *
 * Outputs:
 *  - GEMINI.md             — agent instructions read by agy
 *  - .gemini/rules/monomind.md — rules file for Monomind workflows
 *  - .gemini/helpers/statusline.sh — shell script for the agy status bar
 *  - .gemini/settings.json — wires the status bar command into agy
 */

import { VERSION } from '../index.js';
import type { InitOptions } from './types.js';

/** Generate GEMINI.md — the Antigravity equivalent of CLAUDE.md */
export function generateGeminiMd(_options: InitOptions): string {
  return `# Monomind for Antigravity (agy) — v${VERSION}

> Monomind extends agy with a codebase knowledge graph (Monograph), persistent
> cross-session memory, semantic Second Brain document search, and autonomous
> agent organisations. Monomind runs locally and keeps its state on this machine;
> agy itself sends your prompts and code (including any memory or Second Brain
> excerpts injected into them) to its model provider. See
> https://github.com/monoes/monomind/blob/main/doc/privacy.md

Behavioral rules live in \`.gemini/rules/monomind.md\` and are always enforced.

## Status Bar

The Monomind status bar is wired into agy via \`.gemini/helpers/statusline.sh\`.
It shows live: graph node count, stale-node count, agent routing, cost metrics,
and git state. The bar refreshes automatically whenever agy polls it.

To check system health at any time:
\`\`\`bash
node .gemini/helpers/statusline.cjs
\`\`\`

## MCP Tools — Quick Reference

| Category | Key Tools |
|---|---|
| **Knowledge Graph** | \`monograph_suggest\`, \`monograph_query\`, \`monograph_impact\`, \`monograph_neighbors\`, \`monograph_context\` |
| **Memory** | \`memory_kg_search\`, \`memory_pattern-store\`, \`memory_feedback\`, \`memory_kg_ingest\` |
| **Documents** | \`knowledge_search\`, \`knowledge_ingest\` |
| **Orgs** | \`task_create\`, \`task_status\`, \`system_status\` |

## Org Runtime

Run autonomous background agent teams:
\`\`\`bash
monomind org run <name> --task "..."   # start daemon
monomind org status                    # check all orgs
monomind org questions <name>          # pending human questions
monomind org answer <name> <q-id> "…" # answer an agent question
\`\`\`

Org role provider can be set to \`gemini\` in the org JSON:
\`\`\`json
{ "provider": { "kind": "gemini", "apiKeyEnv": "GEMINI_API_KEY" } }
\`\`\`
`;
}

/** Generate .gemini/rules/monomind.md */
export function generateGeminiRulesMd(_options: InitOptions): string {
  return `# Monomind Workflow Rules for Antigravity

## Knowledge Graph (Monograph)

- Before exploring code: call \`mcp__monomind__monograph_suggest\` with your task description.
- Before editing a symbol: call \`mcp__monomind__monograph_impact\` to see what breaks.
- For targeted lookups: call \`mcp__monomind__monograph_query\` (BM25 search, plus callers, containers and callees of the hits).
- Only fall back to \`grep\`/\`find\` if monograph returns zero results.

## Memory

- Always call \`mcp__monomind__memory_kg_search\` at the start of a task.
- After a helpful search: call \`mcp__monomind__memory_feedback\` with result IDs.
- At session end: distill insights via \`mcp__monomind__memory_kg_ingest\`.

## Mesh

- Other agents on this host can message this one: call \`mesh_inbox\` at the start of each task; \`mesh_who\` lists them, \`mesh_send\` answers.

## Documents (Second Brain)

- User specs, handbooks, and notes are indexed locally.
- Use \`mcp__monomind__knowledge_search\` to retrieve them semantically.
- Results labeled \`[global]\` come from the user's personal cross-project brain.

## Statusline

- The Monomind status bar renders at the bottom of the agy chat window.
- It is driven by \`.gemini/helpers/statusline.sh\` → \`.gemini/helpers/statusline.cjs\`.
- Run \`node .gemini/helpers/statusline.cjs\` to see it in the terminal.
`;
}

/** Generate the .gemini/helpers/statusline.sh wrapper script */
export function generateStatuslineSh(): string {
  return `#!/usr/bin/env bash
# Monomind statusline for Antigravity (agy)
#
# agy calls this script periodically and renders its stdout in the status bar
# at the bottom of the chat window. The script delegates to the local Node.js
# statusline helper which reads .monomind/ metrics and produces ANSI output.
#
# Environment variables agy may pass:
#   ANTIGRAVITY_PROJECT_DIR  — absolute path to the open project root
#   CLAUDE_PROJECT_DIR       — legacy alias (also accepted)

PROJECT_DIR="\${ANTIGRAVITY_PROJECT_DIR:-\${CLAUDE_PROJECT_DIR:-$(pwd)}}"

STATUSLINE_CJS="\${PROJECT_DIR}/.gemini/helpers/statusline.cjs"
if [ -f "\${STATUSLINE_CJS}" ]; then
  node "\${STATUSLINE_CJS}" 2>/dev/null
elif [ -f "\${PROJECT_DIR}/.claude/helpers/statusline.cjs" ]; then
  node "\${PROJECT_DIR}/.claude/helpers/statusline.cjs" 2>/dev/null
fi
`;
}

/** Generate .gemini/settings.json — wires the statusline into agy.
 *  NOTE: currently unused — writeGeminiFiles builds the settings object
 *  inline (it merges into existing settings instead of writing a fresh
 *  file). Kept exported for consumers that want the standalone JSON. */
export function generateAgySettingsJson(_options: InitOptions): string {
  return JSON.stringify(
    {
      statusLine: {
        type: 'command',
        command: '.gemini/helpers/statusline.sh',
      },
    },
    null,
    2,
  );
}
