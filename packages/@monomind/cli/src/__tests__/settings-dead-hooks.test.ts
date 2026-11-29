import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { HELPER_FILES, OBSOLETE_HELPER_NAMES } from '../init/helpers-generator.js';
import { hookIdentity } from '../init/hook-identity.js';
import { generateSettings } from '../init/settings-generator.js';
import { DEFAULT_INIT_OPTIONS, MINIMAL_INIT_OPTIONS } from '../init/types.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, '..', '..', '..', '..', '..');

type Hooks = Record<string, { hooks: { command: string }[] }[]>;

function commands(hooks: Hooks): string[] {
  return Object.values(hooks).flatMap((groups) =>
    groups.flatMap((g) => g.hooks.map((h) => h.command)),
  );
}

// Issue #417: hooks that ran on every session/turn and did nothing.
const DEAD_HOOKS = [
  /auto-memory-hook\.mjs/,
  /hook-handler\.cjs"? status'?$/,
  /hook-handler\.cjs"? notify'?$/,
];

function assertNoDeadHooks(hooks: Hooks): void {
  for (const cmd of commands(hooks)) {
    for (const dead of DEAD_HOOKS) expect(cmd).not.toMatch(dead);
  }
}

describe('dead hooks are not registered (#417)', () => {
  it('the generator writes none of them', () => {
    const hooks = (generateSettings(DEFAULT_INIT_OPTIONS) as { hooks: Hooks }).hooks;
    assertNoDeadHooks(hooks);
    expect(hooks.Notification).toBeUndefined();
  });

  it('Stop carries only the session distil request, and only when enabled (#903)', () => {
    const stop = (options: typeof DEFAULT_INIT_OPTIONS) =>
      (generateSettings(options) as { hooks: Hooks }).hooks.Stop;
    expect(commands({ Stop: stop(DEFAULT_INIT_OPTIONS) })).toEqual([
      expect.stringMatching(/hook-handler\.cjs" kg-distill'$/),
    ]);
    expect(stop(MINIMAL_INIT_OPTIONS)).toBeUndefined();
  });

  for (const rel of ['.claude/settings.json', 'packages/@monomind/cli/.claude/settings.json']) {
    it(`${rel} has none of them`, () => {
      assertNoDeadHooks(JSON.parse(readFileSync(join(REPO_ROOT, rel), 'utf-8')).hooks);
    });
  }

  it('auto-memory-hook.mjs is no longer installed, and init --force removes it', () => {
    expect(HELPER_FILES['auto-memory-hook.mjs']).toBeUndefined();
    expect(OBSOLETE_HELPER_NAMES).toContain('auto-memory-hook.mjs');
  });
});

// A hook-handler.cjs command with no entry in its `handlers` map runs a node
// process that only prints "[OK] Hook: <cmd>": a dead wire.
describe('every hook-handler.cjs command the generator emits has a handler', () => {
  const source = readFileSync(join(REPO_ROOT, '.claude', 'helpers', 'hook-handler.cjs'), 'utf-8');
  const block = source.slice(source.indexOf('const handlers = {'));
  const handlerKeys = new Set([...block.matchAll(/^ {2}'([\w-]+)':/gm)].map((m) => m[1]));

  it('finds the handler map', () => {
    expect(handlerKeys.has('pre-bash')).toBe(true);
  });

  it('wires no command the handler map lacks', () => {
    const hooks = (generateSettings(DEFAULT_INIT_OPTIONS) as { hooks: Hooks }).hooks;
    const wired = commands(hooks)
      .map(hookIdentity)
      .filter((id) => id.startsWith('hook-handler.cjs '))
      .map((id) => id.slice('hook-handler.cjs '.length));
    expect(wired.length).toBeGreaterThan(0);
    expect(wired.filter((cmd) => !handlerKeys.has(cmd))).toEqual([]);
  });
});
