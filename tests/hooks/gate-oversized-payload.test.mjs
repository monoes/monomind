/**
 * The pre-write and pre-bash gates must not allow what they could not read:
 *   - a hook payload over the 1 MiB stdin cap blocks (exit 2) instead of being
 *     treated as an empty payload;
 *   - a secret anywhere in sub-cap Write content is found, not only in the
 *     first 512 KiB.
 *
 * Secret-shaped strings are assembled at run time so this file itself passes
 * the pre-write gate and the pre-commit secret scan.
 */

import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HOOK = path.resolve(__dirname, '../../.claude/helpers/hook-handler.cjs');

const KEY_NAME = 'ANTHROPIC_' + 'API' + '_' + 'KEY';
const FAKE_CRED = 'sk-' + 'ant-' + 'abcdefghijklmnopqrstuvwxyz123456';
const LEAKY_LINE = `${KEY_NAME} = "${FAKE_CRED}"`;

let tmp;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-oversize-'));
});
afterEach(() => {
  try {
    fs.rmSync(tmp, { recursive: true, force: true });
  } catch {}
});

function runHook(command, hookInput) {
  const env = {
    ...process.env,
    GIT_CEILING_DIRECTORIES: path.dirname(fs.realpathSync(tmp)),
    CLAUDE_PROJECT_DIR: tmp,
    MONOMIND_MONOFENCE_GATE: 'off',
    MONOMIND_GRAPH_GATE: 'off',
  };
  delete env.MONOMIND_HOOK_QUIET;
  const r = spawnSync(process.execPath, [HOOK, command], {
    input: JSON.stringify(hookInput),
    encoding: 'utf-8',
    env,
    timeout: 20000,
    maxBuffer: 16 * 1024 * 1024,
  });
  return { code: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}

function expectBlocked(res) {
  expect(res.code).toBe(2);
  expect(res.stdout).toBe('');
  const parsed = JSON.parse(res.stderr.trim().split('\n').pop());
  expect(parsed.decision).toBe('block');
  return parsed;
}

describe('security gates with large payloads', () => {
  it('pre-write blocks a payload over the stdin cap', () => {
    const res = runHook('pre-write', {
      tool_name: 'Write',
      tool_input: { file_path: '/tmp/x.txt', content: 'a'.repeat(1100 * 1024) },
    });
    expect(expectBlocked(res).reason).toMatch(/too large/);
  });

  it('pre-write finds a secret placed past the first 512 KiB', () => {
    const pad = `${'x'.repeat(80)}\n`;
    const before = pad.repeat(Math.ceil((600 * 1024) / pad.length));
    const content = `${before}${LEAKY_LINE}\n${pad.repeat(100)}`;
    expect(content.length).toBeLessThan(900 * 1024);
    const res = runHook('pre-write', {
      tool_name: 'Write',
      tool_input: { file_path: '/tmp/x.ts', content },
    });
    expect(expectBlocked(res).reason).toMatch(/Potential secret/);
  });

  it('pre-bash blocks a destructive command padded past the stdin cap', () => {
    const res = runHook('pre-bash', {
      tool_name: 'Bash',
      tool_input: { command: `${['rm', '-rf', '/tmp/x'].join(' ')} # ${'p'.repeat(1100 * 1024)}` },
    });
    expectBlocked(res);
  });

  it('ordinary small payloads still pass', () => {
    const w = runHook('pre-write', {
      tool_name: 'Write',
      tool_input: { file_path: '/tmp/x.ts', content: 'export const one = 1;\n' },
    });
    expect(w.code).toBe(0);
    expect(w.stdout).toBe('');
    const b = runHook('pre-bash', { tool_name: 'Bash', tool_input: { command: 'ls -la src' } });
    expect(b.code).toBe(0);
  });
});
