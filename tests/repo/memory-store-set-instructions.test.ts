// `memory store` without --upsert refuses an existing key. Shipped instructions
// that overwrite a key by design (status "set", per-month and re-run records)
// must say --upsert.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(__dirname, '..', '..');

/** [file, a substring that identifies the command]. */
const OVERWRITING: [string, string][] = [
  ['.claude/agents/core/coder.md', '`set` is'],
  ['.claude/agents/core/planner.md', '`set` is'],
  ['.claude/agents/core/researcher.md', '`set` is'],
  ['.claude/agents/core/reviewer.md', '`set` is'],
  ['.claude/agents/core/tester.md', '`set` is'],
  ['.claude/agents/monoswarm/monoswarm-memory-manager.md', '`set` is'],
  ['.claude/agents/monoswarm/scout-explorer.md', '`set` is'],
  ['.claude/agents/monoswarm/worker-specialist.md', '`set` is'],
  ['.claude/commands/github/issue-tracker.md', '`set` is'],
  ['.claude/agents/consensus/quorum-manager.md', '--namespace decisions'],
  ['.claude/agents/github/monoswarm-code-review.md', 'review/patterns/'],
  ['.claude/commands/mastermind/createtask.md', 'monomind-task board_id'],
  ['.claude/skills/hooks-automation/SKILL.md', 'swarm/backend/auth-api" --value'],
  ['.claude/skills/agent-browser-testing/SKILL.md', 'login-flow-<app-name>'],
  ['packages/@monomind/cli/claude-overlay/commands/monoes/install.md', '"tool:monotask"'],
  ['packages/@monomind/cli/claude-overlay/commands/monoes/install.md', '"tool:mono-agent"'],
  ['packages/@monomind/cli/claude-overlay/commands/monoes/install.md', '"tool:mono-clip"'],
  ['packages/@monomind/cli/claude-overlay/skills/monomind/browse.md', 'login-flow-<app>'],
  ['packages/@monomind/cli/claude-overlay/skills/monomind/browse-qa.md', 'qa-flow-<app>'],
];

/** Whole shell commands: backslash continuations joined into one line. */
const commands = (file: string) =>
  readFileSync(join(ROOT, file), 'utf-8')
    .replace(/\\\r?\n\s*/g, ' ')
    .split('\n');

describe('instructions that overwrite a memory key pass --upsert', () => {
  it.each(OVERWRITING)('%s (%s)', (file, marker) => {
    const hits = commands(file).filter(
      (line) => line.includes('memory store') && line.includes(marker),
    );
    expect(hits.length).toBeGreaterThan(0);
    for (const line of hits) expect(line).toContain('--upsert');
  });
});
