/**
 * GEMINI.md Generator
 * Generates Antigravity (agy) configuration and rules for Monomind integration.
 *
 * Outputs:
 *  - GEMINI.md                    — agent instructions read by agy
 *  - .agents/rules/monomind.md    — workspace rules file discovered by agy
 *  - .gemini/helpers/statusline.sh — shell script for the agy status bar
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

Behavioral rules live in \`.agents/rules/monomind.md\` and apply to every task.

## Status Bar

Antigravity CLI reads its \`statusLine\` setting from user-level
\`~/.gemini/antigravity-cli/settings.json\` (not project \`.gemini/settings.json\`).
To enable the Monomind status bar in \`agy\`, run \`/statusline\` pointing at this
project's \`.gemini/helpers/statusline.sh\` (or add it under \`statusLine\` in
\`~/.gemini/antigravity-cli/settings.json\`).

To check system health at any time:
\`\`\`bash
node .gemini/helpers/statusline.cjs
\`\`\`

## MCP Tools — Quick Reference

| Category | Key Tools |
|---|---|
| **Knowledge Graph** | \`monograph_brief\`, \`monograph_query\`, \`monograph_impact\`, \`monograph_context\` |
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

To run org roles on Antigravity (using your \`agy\` login), set \`"runtime": "antigravity"\` on the role in the org JSON. For a direct Google API key instead, set:
\`\`\`json
{ "provider": { "kind": "vercel-api-key", "vendor": "google", "apiKeyEnv": "GOOGLE_GENERATIVE_AI_API_KEY" } }
\`\`\`
`;
}

/** Generate .agents/rules/monomind.md (with YAML frontmatter required by agy) */
export function generateGeminiRulesMd(_options: InitOptions): string {
  return `---
trigger: always_on
description: Monomind workflow rules for Antigravity (Monograph, memory, mesh, Second Brain)
---

# Monomind Workflow Rules for Antigravity

## Knowledge Graph (Monograph)

- Use \`mcp__monomind__monograph_impact\` for callers and tests to run; grep is fine for locating text.
- \`mcp__monomind__monograph_brief\` with a task description gives the entry points to start from.

## Memory

- \`mcp__monomind__memory_kg_search\` recalls decisions and facts from earlier sessions.
- After a helpful search, send the result IDs to \`mcp__monomind__memory_feedback\`.
- At session end, distill durable insights with \`mcp__monomind__memory_kg_ingest\`.

## Mesh

- Other agents on this host can message this one: call \`mesh_inbox\` at the start of each task; \`mesh_who\` lists them, \`mesh_send\` answers.

## Documents (Second Brain)

- User specs, handbooks, and notes are indexed locally.
- Use \`mcp__monomind__knowledge_search\` to retrieve them semantically.
- Results labeled \`[global]\` come from the user's personal cross-project brain.

## Statusline

- Antigravity CLI configures its status bar in user-level \`~/.gemini/antigravity-cli/settings.json\` (or via \`/statusline\`).
- Point it at \`.gemini/helpers/statusline.sh\` → \`.gemini/helpers/statusline.cjs\`, or run \`node .gemini/helpers/statusline.cjs\` in the terminal.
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
