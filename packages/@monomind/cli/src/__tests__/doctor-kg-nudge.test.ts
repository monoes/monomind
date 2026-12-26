/**
 * #903: doctor reports whether the Stop hook's session distil request is on and
 * why, and agrees with the hook handler about every environment.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkHookSettings } from '../commands/doctor-hook-settings-checks.js';
import { checkKgNudge, kgNudgeState } from '../commands/doctor-kg-nudge.js';
import { executeUpgrade } from '../init/upgrade.js';

afterEach(() => {
  vi.unstubAllEnvs();
});

const ENVS: [string, Record<string, string>][] = [
  ['unset', {}],
  ['empty', { MONOMIND_KG_NUDGE: '' }],
  ['1', { MONOMIND_KG_NUDGE: '1' }],
  ['true', { MONOMIND_KG_NUDGE: 'true' }],
  ['on', { MONOMIND_KG_NUDGE: 'on' }],
  ['yes', { MONOMIND_KG_NUDGE: 'yes' }],
  ['0', { MONOMIND_KG_NUDGE: '0' }],
  ['false', { MONOMIND_KG_NUDGE: 'false' }],
  ['on in CI', { MONOMIND_KG_NUDGE: '1', CI: 'true' }],
  ['CI', { CI: 'true' }],
  ['CI=false with opt-in', { MONOMIND_KG_NUDGE: 'true', CI: 'false' }],
  ['org role with opt-in', { MONOMIND_KG_NUDGE: 'true', MONOMIND_ORG_ROLE: 'builder' }],
  ['org name with opt-in', { MONOMIND_KG_NUDGE: 'true', MONOMIND_ORG_NAME: 'acme' }],
  ['SDK agent with opt-in', { MONOMIND_KG_NUDGE: 'true', MONOMIND_SDK_AGENT: '1' }],
  ['exec with opt-in', { MONOMIND_KG_NUDGE: 'true', MONOMIND_AGENT_EXEC: '1' }],
  ['headless with opt-in', { MONOMIND_KG_NUDGE: 'true', CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' }],
  ['interactive with opt-in', { MONOMIND_KG_NUDGE: 'true', CLAUDE_CODE_ENTRYPOINT: 'cli' }],
];

describe('doctor: the distil request state (#903)', () => {
  it('is off by default, passes without urging opt-in, and clarifies it does not fill the graph', async () => {
    for (const k of ['MONOMIND_KG_NUDGE', 'CI', 'CLAUDE_CODE_ENTRYPOINT']) vi.stubEnv(k, '');
    for (const k of ['ORG_ROLE', 'ORG_NAME', 'SDK_AGENT', 'AGENT_EXEC'])
      vi.stubEnv(`MONOMIND_${k}`, '');
    const check = await checkKgNudge();
    expect(check.status).toBe('pass');
    expect(check.fix).toBeUndefined();
    expect(check.message).toContain('distil request is off');
    expect(check.message).toContain('off by default');
    expect(check.message).toContain('does not fill the graph');
  });

  it('reports on when explicitly opted in via MONOMIND_KG_NUDGE', async () => {
    for (const k of ['CI', 'CLAUDE_CODE_ENTRYPOINT']) vi.stubEnv(k, '');
    for (const k of ['ORG_ROLE', 'ORG_NAME', 'SDK_AGENT', 'AGENT_EXEC'])
      vi.stubEnv(`MONOMIND_${k}`, '');
    vi.stubEnv('MONOMIND_KG_NUDGE', '1');
    const check = await checkKgNudge();
    expect(check.status).toBe('pass');
    expect(check.message).toContain('distil request is on');
    expect(check.message).toContain('MONOMIND_KG_NUDGE');
    expect(check.message).toContain('apart from the knowledge graph');
  });

  it('names the unattended run that keeps it off even when opted in', () => {
    expect(kgNudgeState({ MONOMIND_KG_NUDGE: '1', CI: 'true' })).toEqual({
      on: false,
      reason: 'unattended here: CI is set',
    });
    expect(
      kgNudgeState({ MONOMIND_KG_NUDGE: 'true', CLAUDE_CODE_ENTRYPOINT: 'sdk-ts' }).reason,
    ).toContain('headless');
  });

  it.each(ENVS)('agrees with the hook handler when %s', (_name, env) => {
    const require = createRequire(import.meta.url);
    const handler = require.resolve(
      '../../../../../.claude/helpers/handlers/kg-distill-handler.cjs',
    );
    const dir = mkdtempSync(join(tmpdir(), 'kg-nudge-parity-'));
    try {
      const transcript = join(dir, 't.jsonl');
      const edit = JSON.stringify({
        type: 'assistant',
        message: { content: [{ type: 'tool_use', name: 'Edit' }] },
      });
      writeFileSync(transcript, `${edit}\n${edit}\n${edit}\n`);
      mkdirSync(join(dir, '.monomind'));
      const clean = Object.fromEntries(
        Object.entries(process.env).filter(([k]) => !/^(MONOMIND_|CLAUDE|CI$)/.test(k)),
      );
      const script = `require(${JSON.stringify(handler)}).handle({CWD:${JSON.stringify(dir)},hookInput:{session_id:'feedc0de-0000-4000-8000-000000000002',transcript_path:${JSON.stringify(transcript)}}})`;
      const run = spawnSync(process.execPath, ['-e', script], {
        env: { ...clean, ...env },
        encoding: 'utf-8',
      });
      expect(run.status).toBe(0);
      expect(run.stdout.includes('"block"')).toBe(kgNudgeState({ ...env }).on);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('doctor & upgrade: Stop kg-distill guard migration (#903)', () => {
  const OLD_DEFAULT_ON =
    'sh -c \'case "$MONOMIND_KG_NUDGE" in 0|false|off|no) exit 0;; esac; [ -z "$MONOMIND_ORG_ROLE$MONOMIND_ORG_NAME$MONOMIND_SDK_AGENT$MONOMIND_AGENT_EXEC" ] || exit 0; exec node "$p/.claude/helpers/hook-handler.cjs" kg-distill\'';
  const OLD_EQUALS_TRUE =
    'sh -c \'[ "$MONOMIND_KG_NUDGE" = true ] || exit 0; exec node "$p/.claude/helpers/hook-handler.cjs" kg-distill\'';

  it('warns when settings still carry either legacy Stop guard', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kg-nudge-settings-'));
    try {
      mkdirSync(join(dir, '.claude'));
      for (const command of [OLD_DEFAULT_ON, OLD_EQUALS_TRUE]) {
        writeFileSync(
          join(dir, '.claude', 'settings.json'),
          JSON.stringify({
            hooks: { Stop: [{ hooks: [{ type: 'command', command, timeout: 5 }] }] },
          }),
        );
        const check = await checkHookSettings(dir);
        expect(check.status).toBe('warn');
        expect(check.message).toContain('outdated Stop guard in Stop: hook-handler.cjs kg-distill');
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('init upgrade refreshes both legacy Stop guards, turns off default-on installs, keeps explicit opt-ins, and preserves existing notes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kg-nudge-upgrade-'));
    try {
      mkdirSync(join(dir, '.claude'), { recursive: true });
      mkdirSync(join(dir, '.monomind', 'data', 'kg-unverified'), { recursive: true });
      const notesMarker = join(dir, '.monomind', 'data', 'kg-unverified', 'memory.db');
      writeFileSync(notesMarker, 'existing-notes-bytes');
      writeFileSync(
        join(dir, '.claude', 'settings.json'),
        JSON.stringify(
          {
            env: { MONOMIND_V1_ENABLED: 'true' },
            hooks: {
              Stop: [{ hooks: [{ type: 'command', command: OLD_DEFAULT_ON, timeout: 5 }] }],
            },
          },
          null,
          2,
        ),
      );

      const up = await executeUpgrade(dir, false);
      expect(up.success).toBe(true);
      const after = JSON.parse(readFileSync(join(dir, '.claude', 'settings.json'), 'utf-8'));
      const cmd: string = after.hooks.Stop[0].hooks[0].command;
      expect(cmd).not.toContain('0|false|off|no');
      expect(cmd).toContain('*) exit 0;;');
      expect(after.env.MONOMIND_KG_NUDGE).toBeUndefined();
      // Existing unverified session notes stay untouched.
      expect(existsSync(notesMarker)).toBe(true);
      expect(readFileSync(notesMarker, 'utf-8')).toBe('existing-notes-bytes');

      // Explicit opt-in with the oldest `= true` guard (e.g. env.MONOMIND_KG_NUDGE="1")
      // also gets refreshed to the current guard while preserving the explicit env value.
      writeFileSync(
        join(dir, '.claude', 'settings.json'),
        JSON.stringify(
          {
            env: { MONOMIND_KG_NUDGE: '1' },
            hooks: {
              Stop: [{ hooks: [{ type: 'command', command: OLD_EQUALS_TRUE, timeout: 5 }] }],
            },
          },
          null,
          2,
        ),
      );
      const upOldest = await executeUpgrade(dir, false);
      expect(upOldest.success).toBe(true);
      const afterOldest = JSON.parse(readFileSync(join(dir, '.claude', 'settings.json'), 'utf-8'));
      expect(afterOldest.env.MONOMIND_KG_NUDGE).toBe('1');
      expect(afterOldest.hooks.Stop[0].hooks[0].command).not.toContain('= true');
      expect(afterOldest.hooks.Stop[0].hooks[0].command).toContain('*) exit 0;;');

      // Explicit opt-in under --settings is preserved too.
      writeFileSync(
        join(dir, '.claude', 'settings.json'),
        JSON.stringify(
          {
            env: { MONOMIND_KG_NUDGE: 'true' },
            hooks: {
              Stop: [{ hooks: [{ type: 'command', command: OLD_DEFAULT_ON, timeout: 5 }] }],
            },
          },
          null,
          2,
        ),
      );
      const upOptIn = await executeUpgrade(dir, true);
      expect(upOptIn.success).toBe(true);
      const afterOptIn = JSON.parse(readFileSync(join(dir, '.claude', 'settings.json'), 'utf-8'));
      expect(afterOptIn.env.MONOMIND_KG_NUDGE).toBe('true');
      expect(afterOptIn.hooks.Stop[0].hooks[0].command).toContain('*) exit 0;;');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
