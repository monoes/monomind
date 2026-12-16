/**
 * CLAUDE.md section generators: behavioral rules, coding principles, layout,
 * architecture and concurrency/agent execution rules.
 */

import { detectStackConventions } from './claudemd-detect.js';
import type { InitOptions } from './types.js';

// --- Section Generators (each returns enforceable markdown) ---

export function behavioralRules(): string {
  return `## Behavioral Rules

- Do what was asked. Add a file only when the task needs it, and no docs or README files unasked.`;
}

export function codingPrinciples(): string {
  return `## Coding Principles

### Think Before Coding
- State assumptions explicitly. If uncertain, ask.
- If multiple interpretations exist, present them — don't pick silently.
- If a simpler approach exists, say so. Push back when warranted.
- If something is unclear, stop. Name what's confusing. Ask.

### Simplicity First
- No features beyond what was asked.
- No abstractions for single-use code.
- No "flexibility" or "configurability" that wasn't requested.
- No error handling for impossible scenarios.
- If you write 200 lines and it could be 50, rewrite it.

### Surgical Changes
- Don't "improve" adjacent code, comments, or formatting.
- Don't refactor things that aren't broken.
- Match existing style, even if you'd do it differently.
- Remove imports/variables/functions that YOUR changes made unused.
- Don't remove pre-existing dead code unless asked.
- Every changed line should trace directly to the user's request.

### Goal-Driven Execution
- Transform tasks into verifiable goals with success criteria.
- "Add validation" → "Write tests for invalid inputs, then make them pass"
- "Fix the bug" → "Write a test that reproduces it, then make it pass"
- For multi-step tasks, state a brief plan with verification steps.`;
}

export function fileOrganization(options: InitOptions): string {
  const { srcDir, testDir } = detectStackConventions(options.targetDir);
  const lines = ['- Keep new files out of the root folder; use the directories below'];
  if (srcDir) lines.push(`- Use \`/${srcDir}\` for source code files`);
  if (testDir) lines.push(`- Use \`/${testDir}\` for test files`);
  lines.push('- Use `/docs` for documentation and `/scripts` for utility scripts');
  return `## File Organization\n\n${lines.join('\n')}`;
}

// GH #412: the DDD / TDD-London / event-sourcing mandates and the
// topology/max-agents "Project Config" were imposed on every project whatever
// its architecture, and cost tokens on every request without changing what
// the model does in it.
export function projectArchitecture(): string {
  return `## Project Architecture

- Keep files under 500 lines
- Use typed interfaces for all public APIs`;
}

export function executionRules(): string {
  return `## Agent Execution Rules

- Spawn independent agents in one message with \`run_in_background: true\` so they run in parallel.
- Then wait for their results instead of polling, and review them all before going on.`;
}
