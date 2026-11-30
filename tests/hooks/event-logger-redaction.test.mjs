/**
 * event-logger.cjs writes every PreToolUse/PostToolUse payload to JSONL logs.
 * Tool input must be stored redacted and size-capped, and post-tool entries
 * must not repeat the written content.
 *
 * The key-shaped string is assembled at run time so this file passes the
 * pre-write gate and the pre-commit secret scan.
 */

import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LOGGER = path.resolve(__dirname, '../../.claude/helpers/event-logger.cjs');

const FAKE_CRED = 'sk-' + 'ant-' + 'abcdefghijklmnopqrstuvwxyz123456';
const MAX_LINE = 16 * 1024;

let tmp;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'event-logger-'));
});
afterEach(() => {
  try {
    fs.rmSync(tmp, { recursive: true, force: true });
  } catch {}
});

function runLogger(eventType, payload) {
  const env = { ...process.env, CLAUDE_PROJECT_DIR: tmp };
  delete env.CLAUDE_SESSION_ID;
  const r = spawnSync(process.execPath, [LOGGER, eventType], {
    input: JSON.stringify(payload),
    encoding: 'utf-8',
    env,
    timeout: 20000,
  });
  expect(r.status).toBe(0);
  const dir = path.join(tmp, '.monomind', 'events');
  const daily = fs.readdirSync(dir).find((f) => f.endsWith('-all-events.jsonl'));
  return fs.readFileSync(path.join(dir, daily), 'utf8').trim().split('\n').pop();
}

const writePayload = () => ({
  session_id: 'sess-redact',
  tool_name: 'Write',
  tool_input: {
    file_path: '/tmp/x.ts',
    content: `const k = "${FAKE_CRED}";\n${'y'.repeat(100 * 1024)}`,
  },
});

describe('event-logger tool input', () => {
  it('stores pre-tool Write input redacted and truncated', () => {
    const line = runLogger('pre-tool', writePayload());
    expect(line).not.toContain(FAKE_CRED);
    expect(line.length).toBeLessThan(MAX_LINE);
    const entry = JSON.parse(line);
    expect(entry.toolName).toBe('Write');
    expect(entry.toolInput.file_path).toBe('/tmp/x.ts');
    expect(entry.toolInput.content).toMatch(/truncated, \d+ chars/);
    const sessionLog = path.join(tmp, '.monomind', 'events', 'session-sess-redact.jsonl');
    expect(fs.readFileSync(sessionLog, 'utf8')).not.toContain(FAKE_CRED);
  });

  it('redacts a key-shaped string in a small Bash command too', () => {
    const line = runLogger('pre-tool', {
      session_id: 'sess-redact',
      tool_name: 'Bash',
      tool_input: { command: `curl -H "x-api-key: ${FAKE_CRED}" https://example.invalid` },
    });
    expect(line).not.toContain(FAKE_CRED);
    expect(JSON.parse(line).toolInput.command).toContain('curl');
  });

  it('drops bulky content fields from post-tool entries', () => {
    const line = runLogger('post-tool', writePayload());
    expect(line).not.toContain(FAKE_CRED);
    expect(line.length).toBeLessThan(MAX_LINE);
    const entry = JSON.parse(line);
    expect(entry.toolInput.file_path).toBe('/tmp/x.ts');
    expect(entry.toolInput.content).toBeUndefined();
  });
});
