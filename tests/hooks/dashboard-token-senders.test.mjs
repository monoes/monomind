/**
 * What the capture and event-logger hooks send to the dashboard, and where.
 * Each helper runs as its own process with http.request replaced by a recorder,
 * so nothing is put on the network.
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const helpers = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../.claude/helpers');
const posix = process.platform !== 'win32';

const RECORDER = `
const http = require('http');
const fs = require('fs');
const { EventEmitter } = require('events');
http.request = (opts) => {
  fs.appendFileSync(process.env.SENT_LOG, JSON.stringify(opts) + '\\n');
  const req = new EventEmitter();
  req.write = () => {};
  req.setTimeout = () => {};
  req.destroy = () => {};
  req.end = () => setImmediate(() => req.emit('error', new Error('recorded')));
  return req;
};
`;

let dir;
let mono;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dash-send-hook-'));
  mono = path.join(dir, '.monomind');
  fs.mkdirSync(path.join(mono, 'capture'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'recorder.cjs'), RECORDER);
  fs.writeFileSync(
    path.join(mono, 'capture', 'active-run.json'),
    JSON.stringify({ org: 'a', runId: 'r', ts: Date.now() }),
  );
});

afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const control = (record) =>
  fs.writeFileSync(path.join(mono, 'control.json'), JSON.stringify(record));
const token = () => fs.writeFileSync(path.join(mono, 'dashboard-token'), 'real-value');
const linkedToken = () => {
  fs.writeFileSync(path.join(dir, 'elsewhere.txt'), 'linked-value');
  fs.symlinkSync(path.join(dir, 'elsewhere.txt'), path.join(mono, 'dashboard-token'));
};

function run(helper, event, input) {
  const log = path.join(dir, 'sent.jsonl');
  execFileSync(
    process.execPath,
    ['--require', path.join(dir, 'recorder.cjs'), path.join(helpers, helper), event],
    {
      cwd: dir,
      input: JSON.stringify(input),
      env: { ...process.env, CLAUDE_PROJECT_DIR: dir, SENT_LOG: log },
      timeout: 20000,
    },
  );
  if (!fs.existsSync(log)) return [];
  return fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse);
}

const capture = () =>
  run('handlers/capture-handler.cjs', 'posttool', {
    tool_name: 'Bash',
    tool_input: { command: 'true' },
    tool_response: 'ok',
  });
const logger = () => run('event-logger.cjs', 'notification', { message: 'hi' });
const spooled = () => fs.readdirSync(path.join(mono, 'capture', 'spool'));

describe('capture-handler', () => {
  it.each([
    ['http://localhost:4999', 'localhost'],
    ['http://127.0.0.1:4999', '127.0.0.1'],
    ['http://[::1]:4999', '::1'],
  ])('sends the token to %s', (url, host) => {
    control({ url });
    token();
    const sent = capture();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ hostname: host, port: 4999 });
    expect(sent[0].headers['x-monomind-token']).toBe('real-value');
  });

  it.each([
    'http://dashboard.invalid:4999',
    'http://192.0.2.7:4999',
    'http://localhost@dashboard.invalid:4999',
    'not a url',
  ])('sends nothing to %s and keeps the event spooled', (url) => {
    control({ url });
    token();
    expect(capture()).toEqual([]);
    expect(spooled()).toHaveLength(1);
  });

  it('uses the default address without a control.json', () => {
    token();
    expect(capture()[0]).toMatchObject({ hostname: 'localhost', port: 4242 });
  });

  // reason: the token is a symlink, which needs extra privileges on Windows
  it.skipIf(!posix)('sends no token read through a link', () => {
    control({ url: 'http://localhost:4999' });
    linkedToken();
    const sent = capture();
    expect(sent).toHaveLength(1);
    expect(sent[0].headers).not.toHaveProperty('x-monomind-token');
  });
});

describe('event-logger', () => {
  const forwarded = () => logger().filter((s) => s.path === '/api/mastermind/event');

  it('sends the token to localhost whatever url control.json names', () => {
    control({ url: 'http://dashboard.invalid:4999', port: 4999 });
    token();
    const sent = forwarded();
    expect(sent.length).toBeGreaterThan(0);
    for (const s of sent) {
      expect(s).toMatchObject({ hostname: 'localhost', port: 4999 });
      expect(s.headers['x-monomind-token']).toBe('real-value');
    }
  });

  // reason: the token is a symlink, which needs extra privileges on Windows
  it.skipIf(!posix)('sends no token read through a link', () => {
    control({ port: 4999 });
    linkedToken();
    const sent = forwarded();
    expect(sent.length).toBeGreaterThan(0);
    for (const s of sent) expect(s.headers).not.toHaveProperty('x-monomind-token');
  });
});
