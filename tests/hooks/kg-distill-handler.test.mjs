/**
 * Tests for .claude/helpers/handlers/kg-distill-handler.cjs (#903): off unless
 * the user sets MONOMIND_KG_NUDGE=true; then a substantive session gets the
 * model-visible distil request exactly once, a trivial or unattended one never.
 * Runs the real hook handler.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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

/** One Stop event in an opted-in session (`env` overrides); returns stdout. */
function stop(lines, { input = {}, env = {} } = {}) {
  const transcript = join(dir, 'transcript.jsonl');
  writeFileSync(transcript, `${lines.join('\n')}\n`);
  const clean = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !/^(MONOMIND_|CLAUDE)/.test(k)),
  );
  const res = spawnSync(process.execPath, [HANDLER, 'kg-distill'], {
    cwd: dir,
    env: {
      ...clean,
      CLAUDE_PROJECT_DIR: dir,
      CLAUDE_CODE_ENTRYPOINT: 'cli',
      MONOMIND_KG_NUDGE: 'true',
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

describe('Stop hook session distil request is opt-in (#903)', () => {
  it.each([
    ['unset', undefined],
    ['empty', ''],
    ['false', 'false'],
    ['another value', '1'],
  ])('asks nothing and marks nothing when MONOMIND_KG_NUDGE is %s', (_name, value) => {
    expect(stop(SUBSTANTIVE, { env: { MONOMIND_KG_NUDGE: value } })).toBe('');
    expect(existsSync(markers())).toBe(false);
  });
});

describe('Stop hook session distil request (#903)', () => {
  it('asks once after a session that edited files, and never again', () => {
    const decision = JSON.parse(stop(SUBSTANTIVE));
    expect(decision.decision).toBe('block');
    expect(decision.reason).toContain('mcp__monomind__memory_kg_ingest');
    expect(decision.reason).toContain(`session-distill:${SESSION}`);
    expect(decision.reason).toContain('no rules');
    expect(decision.reason).toContain('MONOMIND_KG_NUDGE');

    expect(stop(SUBSTANTIVE)).toBe('');
    expect(stop([...SUBSTANTIVE, ...times(40, use('Bash'))])).toBe('');
  });

  it('counts a long investigation without edits as substantive', () => {
    expect(JSON.parse(stop(times(15, use('Read')))).decision).toBe('block');
  });

  it('stays quiet for a trivial session, and asks once it becomes substantive', () => {
    expect(stop([])).toBe('');
    expect(stop([...times(2, use('Edit')), ...times(5, use('Read'))])).toBe('');
    expect(stop(SUBSTANTIVE)).not.toBe('');
  });

  it('does not count subagent turns', () => {
    expect(stop(times(30, use('Edit', { isSidechain: true })))).toBe('');
  });

  it('stays quiet when the session already recorded claims', () => {
    expect(stop([...SUBSTANTIVE, use('mcp__monomind__memory_kg_ingest')])).toBe('');
  });

  it.each([
    ['a stop hook already continuing the turn', { input: { stop_hook_active: true } }],
    ['plan mode', { input: { permission_mode: 'plan' } }],
    ['a session id that is not a plain name', { input: { session_id: '../../escape-me' } }],
    ['an org role', { env: { MONOMIND_ORG_ROLE: 'builder' } }],
    ['an exec’d agent', { env: { MONOMIND_AGENT_EXEC: '1' } }],
    ['a headless run', { env: { CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' } }],
  ])('never asks in %s', (_name, options) => {
    expect(stop(SUBSTANTIVE, options)).toBe('');
  });
});
