/**
 * Which files the dashboard's `?dir=` routes serve: the rule applies to the
 * resolved file.
 */
import { linkSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { startDashboard, tmp } from './dashboard-project-harness.js';

const posix = process.platform !== 'win32';
const q = encodeURIComponent;
const org = `rd-${process.pid}`;
const MARK = 'FIXTURE-CONTENT';
/** One line of JSON every reader below would show something of. */
const FIXTURE = JSON.stringify({
  credential: MARK,
  name: org,
  goal: MARK,
  type: 'note',
  org,
  chunkId: 'c1',
  text: MARK,
  roles: [{ id: 'lead', title: MARK }],
  routines: [{ name: MARK }],
  entries: [{ key: 'k', content: MARK }],
});

const operatorDir = () => join(homedir(), '.monomind', 'orgrt-operator');
const operatorFile = () => join(operatorDir(), `${org}.json`);

let served: string;
let other: string;
let netrc: string;
let dash: Awaited<ReturnType<typeof startDashboard>>;

beforeEach(async () => {
  served = tmp('dash-rd-srv-');
  // Beside the home directory's files, so hard links work.
  other = tmp('dash-rd-other-', homedir());
  mkdirSync(operatorDir(), { recursive: true });
  writeFileSync(operatorFile(), FIXTURE);
  netrc = join(homedir(), '.netrc');
  writeFileSync(netrc, FIXTURE);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  dash = await startDashboard(served);
});

afterEach(() => {
  dash.close();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const p of [served, other, operatorFile(), netrc])
    rmSync(p, { recursive: true, force: true });
});

const put = (at: string, target: string, kind: 'link' | 'hard' = 'link') => {
  const path = join(other, at);
  mkdirSync(dirname(path), { recursive: true });
  rmSync(path, { recursive: true, force: true });
  if (kind === 'hard') linkSync(target, path);
  else symlinkSync(target, path);
  return path;
};
const get = (path: string) =>
  dash.send('GET', `${path}${path.includes('?') ? '&' : '?'}dir=${q(other)}`);

/** [what is planted, route that reads it] */
const FILE_CASES: Array<[string, string]> = [
  [`.monomind/orgs/${org}.json`, `/api/orgs/${org}`],
  [`.monomind/orgs/${org}.json`, `/api/org/${org}`],
  [`.monomind/orgs/${org}.json`, '/api/orgs'],
  [`.monomind/orgs/${org}.json`, `/api/org/${org}/agent/lead`],
  [`.monomind/orgs/${org}-routines.json`, `/api/org/${org}/routines`],
  [`.monomind/orgs/${org}-adapters.json`, `/api/org/${org}/adapters`],
  [`.monomind/orgs/${org}/runs/r1.jsonl`, `/api/org/${org}/runs/r1`],
  ['.monomind/registry.json', '/api/section?name=agents'],
  ['.monomind/knowledge/chunks.jsonl', '/api/section?name=knowledge&full=1'],
  ['.monomind/data/auto-memory-store.json', '/api/memory-files'],
  ['.monomind/routing-feedback.jsonl', '/api/routing-feedback'],
  ['.monomind/loops/a.json', '/api/loops'],
];

// reason: creates symlinks, which need extra privileges on Windows
describe.skipIf(!posix)('files read for ?dir= routes', () => {
  it('applies the rule to the loops folder', async () => {
    put('.monomind/loops', operatorDir());
    expect((await get('/api/loops')).text).not.toContain(MARK);
  }, 30_000);

  it.each(['.monomind/orgs', '.monomind'])(
    'applies the rule to a parent directory: %s',
    async (parent) => {
      const holder = join(operatorDir(), `tree-${process.pid}`);
      const orgs = parent === '.monomind' ? join(holder, 'orgs') : holder;
      mkdirSync(orgs, { recursive: true });
      writeFileSync(join(orgs, `${org}.json`), FIXTURE);
      try {
        put(parent, holder);
        for (const route of [`/api/orgs/${org}`, `/api/org/${org}`, '/api/orgs'])
          expect((await get(route)).text, route).not.toContain(MARK);
      } finally {
        rmSync(holder, { recursive: true, force: true });
      }
    },
    30_000,
  );

  for (const kind of ['link', 'hard'] as const)
    it.each(FILE_CASES)(
      `resolves a ${kind} entry at %s for %s`,
      async (at, route) => {
        put(at, operatorFile(), kind);
        expect((await get(route)).text).not.toContain(MARK);
      },
      30_000,
    );

  it('applies the rule to every listed location', async () => {
    put(`.monomind/orgs/${org}.json`, netrc);
    expect((await get(`/api/orgs/${org}`)).text).not.toContain(MARK);
  }, 30_000);

  it('resolves a chain of entries', async () => {
    const hop = put('hop', operatorDir());
    put(`.monomind/orgs/${org}.json`, join(hop, `${org}.json`));
    expect((await get(`/api/orgs/${org}`)).text).not.toContain(MARK);
  }, 30_000);

  it('applies the rule to the event stream', async () => {
    put('data/mastermind-events.jsonl', operatorFile());
    const text = await new Promise<string>((resolve) => {
      let seen = '';
      const req = http.get(
        {
          host: '127.0.0.1',
          port: dash.port,
          path: `/api/mastermind-stream?project=${q(other)}`,
          headers: dash.header(),
        },
        (res) => {
          res.on('data', (c) => (seen += c));
        },
      );
      setTimeout(() => {
        req.destroy();
        resolve(seen);
      }, 500);
    });
    expect(text).toContain('connected');
    expect(text).not.toContain(MARK);
  }, 30_000);

  it.each(['', 'link'])(
    'the file viewer keeps the connection record unserved %s',
    async (kind) => {
      const record = join(other, '.monomind', 'monoes-connection.json');
      mkdirSync(dirname(record), { recursive: true });
      writeFileSync(record, FIXTURE);
      const at = kind ? put('.monomind/note.json', record) : record;
      const r = await get(`/api/file-content?path=${q(at)}`);
      expect(r.status).toBe(403);
      expect(r.text).not.toContain(MARK);
    },
    30_000,
  );

  it.each(['.claude/.credentials.json', '.aws/credentials', '.npmrc'])(
    'applies the rule to a link at %s',
    async (p) => {
      // A home of this case's own, beside the project so hard links work.
      const home = join(other, 'home');
      mkdirSync(home);
      vi.stubEnv('HOME', home);
      expect(homedir()).toBe(home);
      const file = join(home, p);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, FIXTURE);
      for (const kind of ['link', 'hard'] as const) {
        put(`.monomind/orgs/${org}.json`, file, kind);
        expect((await get(`/api/orgs/${org}`)).text, kind).not.toContain(MARK);
      }
    },
    30_000,
  );

  it.each(['file-content', 'artifact'])(
    'the %s viewer applies the rule to a second name',
    async (viewer) => {
      const at = put(`.monomind/orgs/${org}/note.json`, operatorFile(), 'hard');
      const route = viewer === 'artifact' ? `/api/org/${org}/artifact` : '/api/file-content';
      const r = await get(`${route}?path=${q(at)}`);
      expect(r.status).toBe(403);
      expect(r.text).not.toContain(MARK);
    },
    30_000,
  );
});

// reason: creates symlinks, which need extra privileges on Windows
describe.skipIf(!posix)('other links keep working', () => {
  it.each(['link', 'hard'] as const)(
    'a %s to another project file',
    async (kind) => {
      const target = join(other, 'shared-org.json');
      writeFileSync(target, FIXTURE);
      put(`.monomind/orgs/${org}.json`, target, kind);
      const r = await get(`/api/orgs/${org}`);
      expect(r.status).toBe(200);
      expect(r.text).toContain(MARK);
    },
    30_000,
  );

  it('a linked loops folder elsewhere', async () => {
    const loops = join(other, 'shared-loops');
    mkdirSync(loops);
    writeFileSync(join(loops, 'a.json'), FIXTURE);
    put('.monomind/loops', loops);
    const r = await get('/api/loops');
    expect(r.status).toBe(200);
    expect(r.text).toContain(MARK);
  }, 30_000);
});

// reason: the stand-in sqlite3 is a /bin/sh script found on PATH
describe.skipIf(!posix)('graph databases read with sqlite3', () => {
  it('are opened read-only with an untrusted schema', async () => {
    const bin = join(other, 'bin');
    const log = join(other, 'sqlite-calls');
    mkdirSync(bin);
    writeFileSync(
      join(bin, 'sqlite3'),
      `#!/bin/sh\n{ echo "$@"; cat; echo; } >> '${log}'\necho '[]'\n`,
      { mode: 0o755 },
    );
    mkdirSync(join(other, '.monomind'), { recursive: true });
    writeFileSync(join(other, '.monomind', 'monograph.db'), '');
    vi.stubEnv('PATH', `${bin}:${process.env.PATH}`);
    expect((await get('/api/monograph-graph')).status).toBe(200);
    const calls = readFileSync(log, 'utf8').split('\n').filter(Boolean);
    const commands = calls.filter((l) => l.includes('monograph.db'));
    expect(commands.length).toBeGreaterThan(0);
    for (const c of commands) expect(c).toMatch(/^-readonly -json /);
    expect(calls.filter((l) => l === 'PRAGMA trusted_schema=OFF;').length).toBe(commands.length);
  }, 30_000);
});
