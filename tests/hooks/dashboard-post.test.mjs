/**
 * .claude/helpers/dashboard-post.cjs: what the command and skill snippets send
 * to the dashboard, and to whom. Refusals run with net.connect replaced by a
 * recorder, so nothing is put on the network; delivery uses loopback servers.
 */
import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  beyondChallenges,
  closeListeners,
  genuine,
  IMPOSTORS,
  impostor,
  PAIRED,
  writeIdentity,
} from './fake-dashboard.mjs';

const HELPER = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../.claude/helpers/dashboard-post.cjs',
);
const posix = process.platform !== 'win32';

const RECORDER = `
const fs = require('fs');
const net = require('net');
const { Duplex } = require('stream');
net.connect = (options) => {
  fs.appendFileSync(process.env.SENT_LOG, JSON.stringify(options) + '\\n');
  const socket = new Duplex({ read() {}, write: (_c, _e, done) => done() });
  for (const name of ['setKeepAlive', 'setNoDelay', 'setTimeout', 'ref', 'unref'])
    socket[name] = () => socket;
  setImmediate(() => socket.destroy(new Error('recorded')));
  return socket;
};
`;

let dir;
let mono;
let home;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dash-post-'));
  mono = path.join(dir, '.monomind');
  home = path.join(dir, 'home');
  writeIdentity(home);
  fs.mkdirSync(mono, { recursive: true });
  fs.mkdirSync(path.join(dir, '.git'));
  fs.writeFileSync(path.join(dir, 'recorder.cjs'), RECORDER);
});

afterEach(async () => {
  await closeListeners();
  fs.rmSync(dir, { recursive: true, force: true });
});

const control = (record) =>
  fs.writeFileSync(path.join(mono, 'control.json'), JSON.stringify(record));
const token = () => fs.writeFileSync(path.join(mono, 'dashboard-token'), `${PAIRED}\n`);

/** The user's dashboard; `reply` answers what follows the check. */
const serve = (reply) => genuine(reply ? { reply: (_req, res) => reply(res) } : {});
const posts = (dash) => dash.seen.filter((r) => r.method === 'POST');

function run(args, { cwd = dir, record = false } = {}) {
  const log = path.join(dir, 'sent.jsonl');
  const pre = record ? ['--require', path.join(dir, 'recorder.cjs')] : [];
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [...pre, HELPER, ...args],
      {
        cwd,
        env: { ...process.env, HOME: home, USERPROFILE: home, SENT_LOG: log },
        timeout: 20000,
      },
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
    expect(posts(dash)).toHaveLength(1);
    expect(posts(dash)[0]).toMatchObject({ url: '/api/mastermind/event', body: EVENT });
    expect(posts(dash)[0].headers).toMatchObject({
      'content-type': 'application/json',
      'x-monomind-token': PAIRED,
    });
  });

  it('posts an org stop', async () => {
    const dash = await serve();
    control({ url: `${dash.url}/ignored?x=1` });
    token();
    expect((await run(['org-stop', 'content-team_2'])).code).toBe(0);
    expect(posts(dash)[0]).toMatchObject({ url: '/api/orgs/content-team_2/stop', body: '' });
    expect(posts(dash)[0].headers['x-monomind-token']).toBe(PAIRED);
  });

  it('reads the project root from a directory below it', async () => {
    const dash = await serve();
    control({ url: dash.url });
    token();
    const below = path.join(dir, 'a', 'b');
    fs.mkdirSync(below, { recursive: true });
    await run(['event', EVENT], { cwd: below });
    expect(posts(dash)[0].headers['x-monomind-token']).toBe(PAIRED);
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
    expect(posts(dash)).toHaveLength(1);
    expect(other.seen).toEqual([]);
  });

  it('reports a refused request through the exit code', async () => {
    const dash = await serve((res) => {
      res.writeHead(403);
      res.end();
    });
    control({ url: dash.url });
    token();
    expect((await run(['event', EVENT])).code).toBe(1);
    expect(posts(dash)).toHaveLength(1);
  });

  it.each(IMPOSTORS)(
    'sends neither event nor token to a listener that %s, and prints nothing',
    async (_name, how) => {
      const other = await impostor(how);
      control({ url: other.url });
      token();
      for (const args of [
        ['event', EVENT],
        ['org-stop', 'a'],
      ]) {
        const { code, stdout, stderr } = await run(args);
        expect(code).toBe(1);
        expect(stdout + stderr).toBe('');
      }
      expect(other.seen).toHaveLength(2);
      expect(beyondChallenges(other.seen)).toEqual([]);
    },
  );

  it('contacts nothing without a token', async () => {
    const dash = await serve();
    control({ url: dash.url });
    expect((await run(['event', EVENT])).code).toBe(1);
    expect(dash.seen).toEqual([]);
  });
});

describe('address', () => {
  it.each(['http://localhost:4999', 'http://[::1]:4999'])(
    'connects to the IPv4 loopback address for %s',
    async (url) => {
      control({ url });
      token();
      const { sent } = await run(['event', EVENT], { record: true });
      expect(sent).toEqual([{ host: '127.0.0.1', port: 4999 }]);
    },
  );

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
      expect(stderr).not.toContain(PAIRED);
    }
  });

  it('contacts nothing for an https address, which no dashboard serves', async () => {
    control({ url: 'https://127.0.0.1:4999' });
    token();
    const { code, sent } = await run(['event', EVENT], { record: true });
    expect(sent).toEqual([]);
    expect(code).toBe(1);
  });

  it.each([
    ['no control.json', () => {}],
    ['a control.json without url', () => control({ port: 4999 })],
    ['an unreadable control.json', () => fs.writeFileSync(path.join(mono, 'control.json'), '{')],
  ])('uses the default with %s', async (_name, setup) => {
    setup();
    token();
    const { sent } = await run(['event', EVENT], { record: true });
    expect(sent).toEqual([{ host: '127.0.0.1', port: 4242 }]);
  });
});

describe('token file', () => {
  beforeEach(() => {
    control({ url: 'http://localhost:4999' });
    fs.writeFileSync(path.join(dir, 'elsewhere.txt'), PAIRED);
  });

  // reason: the symlink case needs extra privileges on Windows
  it.skipIf(!posix).each([
    ['a symlink', fs.symlinkSync],
    ['a hard link', fs.linkSync],
  ])('is not read through %s, so nothing is contacted', async (_name, link) => {
    link(path.join(dir, 'elsewhere.txt'), path.join(mono, 'dashboard-token'));
    const { sent } = await run(['event', EVENT], { record: true });
    expect(sent).toEqual([]);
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
