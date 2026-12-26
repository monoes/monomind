import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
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

  it('Stop carries only the session distil request, and not under init --minimal (#903)', () => {
    const stop = (options: typeof DEFAULT_INIT_OPTIONS) =>
      (generateSettings(options) as { hooks: Hooks }).hooks.Stop;
    expect(commands({ Stop: stop(DEFAULT_INIT_OPTIONS) })).toEqual([
      expect.stringMatching(/hook-handler\.cjs" kg-distill'$/),
    ]);
    expect(stop(MINIMAL_INIT_OPTIONS)).toBeUndefined();
  });

  // reason: the generated hook command is POSIX `sh -c`, and the node stand-in is a shell script
  it.skipIf(process.platform === 'win32')(
    'the Stop hook starts no node process when the request is switched off or unattended (#903)',
    () => {
      const settings = generateSettings(DEFAULT_INIT_OPTIONS) as {
        hooks: Hooks;
        env: Record<string, string>;
      };
      expect(settings.env).not.toHaveProperty('MONOMIND_KG_NUDGE');
      const [command] = commands({ Stop: settings.hooks.Stop });
      const dir = mkdtempSync(join(tmpdir(), 'kg-distill-cmd-'));
      const ran = join(dir, 'node-ran');
      writeFileSync(join(dir, 'node'), '#!/bin/sh\necho "$@" > "$NODE_RAN"\n', { mode: 0o755 });
      const run = (env: Record<string, string>) =>
        spawnSync('sh', ['-c', command], {
          cwd: dir,
          env: {
            PATH: `${dir}${delimiter}${process.env.PATH}`,
            CLAUDE_PROJECT_DIR: dir,
            NODE_RAN: ran,
            ...env,
          },
          input: '{}',
          encoding: 'utf-8',
        });
      try {
        // Unset, empty, off values and unattended runs exit without starting node.
        const off: Record<string, string>[] = [
          {},
          { MONOMIND_KG_NUDGE: '' },
          { MONOMIND_KG_NUDGE: '0' },
          { MONOMIND_KG_NUDGE: 'false' },
          { MONOMIND_KG_NUDGE: '1', MONOMIND_ORG_ROLE: 'builder' },
          { MONOMIND_KG_NUDGE: 'true', MONOMIND_SDK_AGENT: '1' },
        ];
        for (const env of off) {
          expect(run(env)).toMatchObject({ status: 0, stdout: '', stderr: '' });
          expect(existsSync(ran)).toBe(false);
        }
        // Only explicit opt-in values run the handler in an interactive session.
        const on: Record<string, string>[] = [
          { MONOMIND_KG_NUDGE: '1' },
          { MONOMIND_KG_NUDGE: 'true' },
          { MONOMIND_KG_NUDGE: 'on' },
          { MONOMIND_KG_NUDGE: 'yes' },
          { MONOMIND_KG_NUDGE: 'TRUE' },
        ];
        for (const env of on) {
          rmSync(ran, { force: true });
          expect(run(env).status).toBe(0);
          expect(readFileSync(ran, 'utf-8')).toContain('hook-handler.cjs kg-distill');
        }
      } finally {
        rmSync(join(dir, 'node'), { force: true });
        rmSync(ran, { force: true });
        rmdirSync(dir);
      }
    },
  );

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
