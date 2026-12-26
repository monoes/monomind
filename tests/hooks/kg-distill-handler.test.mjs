/**
 * Tests for .claude/helpers/handlers/kg-distill-handler.cjs (#903): off by
 * default, opt-in with MONOMIND_KG_NUDGE=1 (or true/on/yes); a substantive
 * interactive session gets the model-visible distil request exactly once, a
 * trivial or unattended one never. Runs the real hook handler.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const HANDLER = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../../.claude/helpers/hook-handler.cjs',
);
const SESSION = '11111111-2222-3333-4444-555555555555';

let dir;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'kg-distill-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const use = (name, extra = {}) =>
  JSON.stringify({
    type: 'assistant',
    ...extra,
    message: { content: [{ type: 'tool_use', name, input: {} }] },
  });
const times = (n, line) => Array.from({ length: n }, () => line);

/** One Stop event in an interactive session (`env` overrides); returns stdout. */
function stop(lines, { input = {}, env = {} } = {}) {
  const transcript = join(dir, 'transcript.jsonl');
  writeFileSync(transcript, `${lines.join('\n')}\n`);
  const clean = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !/^(MONOMIND_|CLAUDE|CI$|GITHUB_ACTIONS$)/.test(k)),
  );
  const res = spawnSync(process.execPath, [HANDLER, 'kg-distill'], {
    cwd: dir,
    env: {
      ...clean,
      CLAUDE_PROJECT_DIR: dir,
      CLAUDE_CODE_ENTRYPOINT: 'cli',
      ...env,
    },
    input: JSON.stringify({
      session_id: SESSION,
      transcript_path: transcript,
      hook_event_name: 'Stop',
      stop_hook_active: false,
      ...input,
    }),
    encoding: 'utf-8',
  });
  expect(res.status).toBe(0);
  return res.stdout.trim();
}

const SUBSTANTIVE = times(3, use('Edit'));
const markers = () => join(dir, '.monomind', 'data', 'kg-distill-requests');

describe('Stop hook session distil request is off by default and opt-in (#903)', () => {
  it.each([
    ['1', '1'],
    ['true', 'true'],
    ['on', 'on'],
    ['yes', 'yes'],
    ['TRUE', 'TRUE'],
  ])('asks once in an interactive session when MONOMIND_KG_NUDGE is %s', (_name, value) => {
    expect(JSON.parse(stop(SUBSTANTIVE, { env: { MONOMIND_KG_NUDGE: value } })).decision).toBe(
      'block',
    );
  });

  it.each([
    ['unset', undefined],
    ['empty', ''],
    ['0', '0'],
    ['false', 'false'],
    ['off', 'off'],
    ['NO', 'NO'],
    ['padded 0', ' 0 '],
  ])('asks nothing and marks nothing when MONOMIND_KG_NUDGE is %s', (_name, value) => {
    const env = value === undefined ? {} : { MONOMIND_KG_NUDGE: value };
    expect(stop(SUBSTANTIVE, { env })).toBe('');
    expect(existsSync(markers())).toBe(false);
  });

  it.each([
    ['CI', { CI: 'true' }],
    ['a headless SDK run', { CLAUDE_CODE_ENTRYPOINT: 'sdk-ts' }],
    ['an SDK agent', { MONOMIND_SDK_AGENT: '1' }],
    ['an org name', { MONOMIND_ORG_NAME: 'acme' }],
  ])('asks nothing in %s, even when MONOMIND_KG_NUDGE=true', (_name, env) => {
    expect(stop(SUBSTANTIVE, { env: { MONOMIND_KG_NUDGE: 'true', ...env } })).toBe('');
    expect(existsSync(markers())).toBe(false);
  });

  it('adds one short fixed request and cannot loop', () => {
    const first = JSON.parse(stop(SUBSTANTIVE, { env: { MONOMIND_KG_NUDGE: '1' } }));
    expect(first.reason.length).toBeLessThan(900);
    // The turn it forces ends in another Stop event: that one, and every later one, is silent.
    expect(
      stop(SUBSTANTIVE, { input: { stop_hook_active: true }, env: { MONOMIND_KG_NUDGE: '1' } }),
    ).toBe('');
    expect(stop(SUBSTANTIVE, { env: { MONOMIND_KG_NUDGE: '1' } })).toBe('');
    expect(readdirSync(markers())).toEqual([SESSION]);
  });
});

describe('Stop hook session distil request when opted in (#903)', () => {
  const stopOptIn = (lines, { input = {}, env = {} } = {}) =>
    stop(lines, { input, env: { MONOMIND_KG_NUDGE: '1', ...env } });

  it('asks once after a session that edited files, and never again', () => {
    const decision = JSON.parse(stopOptIn(SUBSTANTIVE));
    expect(decision.decision).toBe('block');
    expect(decision.reason).toContain('mcp__monomind__memory_kg_ingest');
    expect(decision.reason).toContain(`session-distill:${SESSION}`);
    expect(decision.reason).toContain('no rules');
    expect(decision.reason).toContain('MONOMIND_KG_NUDGE=1');

    expect(stopOptIn(SUBSTANTIVE)).toBe('');
    expect(stopOptIn([...SUBSTANTIVE, ...times(40, use('Bash'))])).toBe('');
  });

  it('counts a long investigation without edits as substantive', () => {
    expect(JSON.parse(stopOptIn(times(15, use('Read')))).decision).toBe('block');
  });

  it('stays quiet for a trivial session, and asks once it becomes substantive', () => {
    expect(stopOptIn([])).toBe('');
    expect(stopOptIn([...times(2, use('Edit')), ...times(5, use('Read'))])).toBe('');
    expect(stopOptIn(SUBSTANTIVE)).not.toBe('');
  });

  it('does not count subagent turns', () => {
    expect(stopOptIn(times(30, use('Edit', { isSidechain: true })))).toBe('');
  });

  it('stays quiet when the session already recorded claims', () => {
    expect(stopOptIn([...SUBSTANTIVE, use('mcp__monomind__memory_kg_ingest')])).toBe('');
  });

  it.each([
    ['a stop hook already continuing the turn', { input: { stop_hook_active: true } }],
    ['plan mode', { input: { permission_mode: 'plan' } }],
    ['a session id that is not a plain name', { input: { session_id: '../../escape-me' } }],
    ['an org role', { env: { MONOMIND_ORG_ROLE: 'builder' } }],
    ['an exec’d agent', { env: { MONOMIND_AGENT_EXEC: '1' } }],
    ['a headless run', { env: { CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' } }],
  ])('never asks in %s', (_name, options) => {
    expect(stopOptIn(SUBSTANTIVE, options)).toBe('');
  });
});
