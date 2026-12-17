/**
 * #903: doctor reports whether the Stop hook's session distil request is on and
 * why, and agrees with the hook handler about every environment.
 */

import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkHookSettings } from '../commands/doctor-hook-settings-checks.js';
import { checkKgNudge, kgNudgeState } from '../commands/doctor-kg-nudge.js';

afterEach(() => {
  vi.unstubAllEnvs();
});

const ENVS: [string, Record<string, string>][] = [
  ['unset', {}],
  ['empty', { MONOMIND_KG_NUDGE: '' }],
  ['true', { MONOMIND_KG_NUDGE: 'true' }],
  ['0', { MONOMIND_KG_NUDGE: '0' }],
  ['false', { MONOMIND_KG_NUDGE: 'false' }],
  ['off in CI', { MONOMIND_KG_NUDGE: '0', CI: 'true' }],
  ['CI', { CI: 'true' }],
  ['CI=false', { CI: 'false' }],
  ['org role', { MONOMIND_ORG_ROLE: 'builder' }],
  ['org name', { MONOMIND_ORG_NAME: 'acme' }],
  ['SDK agent', { MONOMIND_SDK_AGENT: '1' }],
  ['exec', { MONOMIND_AGENT_EXEC: '1' }],
  ['headless', { CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' }],
  ['interactive', { CLAUDE_CODE_ENTRYPOINT: 'cli' }],
];

describe('doctor: the distil request state (#903)', () => {
  it('is on by default, with the reason', async () => {
    for (const k of ['MONOMIND_KG_NUDGE', 'CI', 'CLAUDE_CODE_ENTRYPOINT']) vi.stubEnv(k, '');
    for (const k of ['ORG_ROLE', 'ORG_NAME', 'SDK_AGENT', 'AGENT_EXEC'])
      vi.stubEnv(`MONOMIND_${k}`, '');
    const check = await checkKgNudge();
    expect(check.status).toBe('pass');
    expect(check.message).toContain('distil request is on');
    expect(check.message).toContain('default for interactive sessions');
  });

  it('says the off switch is what turned it off', async () => {
    vi.stubEnv('MONOMIND_KG_NUDGE', '0');
    const check = await checkKgNudge();
    expect(check.message).toContain('distil request is off');
    expect(check.message).toContain('MONOMIND_KG_NUDGE=0');
  });

  it('names the unattended run that keeps it off', () => {
    expect(kgNudgeState({ CI: 'true' })).toEqual({
      on: false,
      reason: 'unattended here: CI is set',
    });
    expect(kgNudgeState({ CLAUDE_CODE_ENTRYPOINT: 'sdk-ts' }).reason).toContain('headless');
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

describe('doctor: hook settings with the old Stop guard (#903)', () => {
  it('warns that the request stays off until init upgrade --settings', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kg-nudge-settings-'));
    try {
      mkdirSync(join(dir, '.claude'));
      const command = `sh -c '[ "$MONOMIND_KG_NUDGE" = true ] || exit 0; exec node "$p/.claude/helpers/hook-handler.cjs" kg-distill'`;
      writeFileSync(
        join(dir, '.claude', 'settings.json'),
        JSON.stringify({
          hooks: { Stop: [{ hooks: [{ type: 'command', command, timeout: 5 }] }] },
        }),
      );
      const check = await checkHookSettings(dir);
      expect(check.status).toBe('warn');
      expect(check.message).toContain('old opt-in form of Stop: hook-handler.cjs kg-distill');
      expect(check.fix).toContain('init upgrade --settings');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
