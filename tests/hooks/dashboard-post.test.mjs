/**
 * .claude/helpers/dashboard-post.cjs: what the command and skill snippets send
 * to the dashboard, and where. Refusals run with http(s).request replaced by a
 * recorder, so nothing is put on the network; delivery uses loopback servers.
 */
import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const HELPER = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../.claude/helpers/dashboard-post.cjs',
);
const posix = process.platform !== 'win32';

const RECORDER = `
const fs = require('fs');
const { EventEmitter } = require('events');
for (const name of ['http', 'https']) {
  require(name).request = (opts) => {
    fs.appendFileSync(process.env.SENT_LOG, JSON.stringify({ scheme: name, ...opts }) + '\\n');
    const req = new EventEmitter();
    req.setTimeout = () => {};
    req.destroy = () => {};
    req.end = () => setImmediate(() => req.emit('error', new Error('recorded')));
    return req;
  };
}
`;

let dir;
let mono;
let servers;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dash-post-'));
  mono = path.join(dir, '.monomind');
  fs.mkdirSync(mono, { recursive: true });
  fs.mkdirSync(path.join(dir, '.git'));
  fs.writeFileSync(path.join(dir, 'recorder.cjs'), RECORDER);
  servers = [];
});

afterEach(async () => {
  await Promise.all(servers.map((s) => new Promise((done) => s.close(done))));
  fs.rmSync(dir, { recursive: true, force: true });
});

const control = (record) =>
  fs.writeFileSync(path.join(mono, 'control.json'), JSON.stringify(record));
const token = () => fs.writeFileSync(path.join(mono, 'dashboard-token'), 'real-value\n');

/** A loopback server that records its requests and answers with `reply`. */
async function serve(reply = (res) => res.end('{}')) {
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => {
      body += c;
    });
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, body });
      reply(res);
    });
  });
  servers.push(server);
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  return { seen, url: `http://127.0.0.1:${server.address().port}` };
}

function run(args, { cwd = dir, record = false } = {}) {
  const log = path.join(dir, 'sent.jsonl');
  const pre = record ? ['--require', path.join(dir, 'recorder.cjs')] : [];
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [...pre, HELPER, ...args],
      { cwd, env: { ...process.env, SENT_LOG: log }, timeout: 20000 },
      (err, stdout, stderr) => {
        const sent = fs.existsSync(log)
          ? fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse)
          : [];
        resolve({ code: err ? err.code : 0, stdout, stderr, sent });
      },
    );
  });
}

const EVENT = '{"type":"loop:tick","note":"@not-a-file"}';

describe('delivery', () => {
  it('posts an event with the token', async () => {
    const dash = await serve();
    control({ url: dash.url });
    token();
    expect((await run(['event', EVENT])).code).toBe(0);
    expect(dash.seen).toHaveLength(1);
    expect(dash.seen[0]).toMatchObject({
      method: 'POST',
      url: '/api/mastermind/event',
      body: EVENT,
    });
    expect(dash.seen[0].headers).toMatchObject({
      'content-type': 'application/json',
      'x-monomind-token': 'real-value',
    });
  });

  it('posts an org stop', async () => {
    const dash = await serve();
    control({ url: `${dash.url}/ignored?x=1` });
    token();
    expect((await run(['org-stop', 'content-team_2'])).code).toBe(0);
    expect(dash.seen[0]).toMatchObject({
      method: 'POST',
      url: '/api/orgs/content-team_2/stop',
      body: '',
    });
    expect(dash.seen[0].headers['x-monomind-token']).toBe('real-value');
  });

  it('reads the project root from a directory below it', async () => {
    const dash = await serve();
    control({ url: dash.url });
    token();
    const below = path.join(dir, 'a', 'b');
    fs.mkdirSync(below, { recursive: true });
    await run(['event', EVENT], { cwd: below });
    expect(dash.seen[0].headers['x-monomind-token']).toBe('real-value');
  });

  it('does not follow a redirect', async () => {
    const other = await serve();
    const dash = await serve((res) => {
      res.writeHead(307, { Location: `${other.url}/api/mastermind/event` });
      res.end();
    });
    control({ url: dash.url });
    token();
    expect((await run(['event', EVENT])).code).toBe(1);
    expect(dash.seen).toHaveLength(1);
    expect(other.seen).toEqual([]);
  });

  it('reports a refused request through the exit code', async () => {
    const dash = await serve((res) => {
      res.writeHead(403);
      res.end();
    });
    control({ url: dash.url });
    expect((await run(['event', EVENT])).code).toBe(1);
    expect(dash.seen[0].headers).not.toHaveProperty('x-monomind-token');
  });
});

describe('address', () => {
  it.each([
    ['http://localhost:4999', 'http', 'localhost'],
    ['http://[::1]:4999', 'http', '::1'],
    ['https://127.0.0.1:4999', 'https', '127.0.0.1'],
  ])('sends to %s', async (url, scheme, hostname) => {
    control({ url });
    token();
    const { sent } = await run(['event', EVENT], { record: true });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ scheme, hostname, port: '4999' });
  });

  it.each([
    'http://dashboard.invalid:4999',
    'http://192.0.2.7:4999',
    'http://localhost.dashboard.invalid:4999',
    'http://localhost@dashboard.invalid:4999',
    'http://user:pw@localhost:4999',
    'ftp://localhost:4999',
    'not a url',
  ])('sends nothing to %s', async (url) => {
    control({ url });
    token();
    for (const args of [
      ['event', EVENT],
      ['org-stop', 'a'],
    ]) {
      const { code, sent, stderr } = await run(args, { record: true });
      expect(sent).toEqual([]);
      expect(code).toBe(1);
      expect(stderr).toContain('not a loopback address');
      expect(stderr).not.toContain('real-value');
    }
  });

  it.each([
    ['no control.json', () => {}],
    ['a control.json without url', () => control({ port: 4999 })],
    ['an unreadable control.json', () => fs.writeFileSync(path.join(mono, 'control.json'), '{')],
  ])('uses the default with %s', async (_name, setup) => {
    setup();
    token();
    const { sent } = await run(['event', EVENT], { record: true });
    expect(sent[0]).toMatchObject({ hostname: 'localhost', port: '4242' });
  });
});

describe('token file', () => {
  beforeEach(() => {
    control({ url: 'http://localhost:4999' });
    fs.writeFileSync(path.join(dir, 'elsewhere.txt'), 'linked-value');
  });

  // reason: the symlink case needs extra privileges on Windows
  it.skipIf(!posix).each([
    ['a symlink', fs.symlinkSync],
    ['a hard link', fs.linkSync],
  ])('is not read through %s', async (_name, link) => {
    link(path.join(dir, 'elsewhere.txt'), path.join(mono, 'dashboard-token'));
    const { sent } = await run(['event', EVENT], { record: true });
    expect(sent).toHaveLength(1);
    expect(sent[0].headers).not.toHaveProperty('x-monomind-token');
  });
});

describe('arguments', () => {
  it.each([
    [[]],
    [['event']],
    [['other', EVENT]],
    [['event', EVENT, 'extra']],
    [['org-stop', '']],
    [['org-stop', '..']],
    [['org-stop', 'a/b']],
    [['org-stop', 'a?dir=x']],
    [['org-stop', 'a'.repeat(65)]],
  ])('sends nothing for %j', async (args) => {
    token();
    const { code, sent } = await run(args, { record: true });
    expect(sent).toEqual([]);
    expect(code).toBe(2);
  });
});
