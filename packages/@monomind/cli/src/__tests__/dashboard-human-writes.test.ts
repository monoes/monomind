/**
 * Dashboard writes that take the browser's human session, and the graph
 * document build's project rule.
 */
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { startDashboard, tmp } from './dashboard-project-harness.js';

const posix = process.platform !== 'win32';
const q = encodeURIComponent;

let served: string;
let other: string;
let memDir: string;
let dash: Awaited<ReturnType<typeof startDashboard>>;

beforeEach(async () => {
  served = tmp('dash-hw-srv-');
  other = tmp('dash-hw-other-');
  mkdirSync(join(other, '.monomind', 'orgs'), { recursive: true });
  memDir = join(homedir(), '.claude', 'projects', other.replace(/[^A-Za-z0-9]/g, '-'), 'memory');
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  dash = await startDashboard(served);
});

afterEach(() => {
  dash.close();
  vi.restoreAllMocks();
  for (const p of [served, other, join(memDir, '..')]) rmSync(p, { recursive: true, force: true });
});

const human = async () => {
  const { humanSessionCookie } = await import('../ui/human-auth.mjs' as string);
  return { cookie: String(humanSessionCookie()).split(';')[0] };
};

const memory = (method: string, extra?: object) =>
  dash.send(
    method,
    `/api/memory-file?dir=${q(other)}`,
    { filename: 'note.md', content: 'hello' },
    extra,
  );

describe('/api/memory-file', () => {
  it('takes the human session', async () => {
    expect((await memory('PUT')).status).toBe(403);
    expect(existsSync(join(memDir, 'note.md'))).toBe(false);
    expect((await memory('PUT', await human())).status).toBe(200);
    expect(readFileSync(join(memDir, 'note.md'), 'utf8')).toBe('hello');
    expect((await memory('DELETE')).status).toBe(403);
    expect(existsSync(join(memDir, 'note.md'))).toBe(true);
    expect((await memory('DELETE', await human())).status).toBe(200);
    expect(existsSync(join(memDir, 'note.md'))).toBe(false);
  }, 30_000);
});

describe.each(['goals', 'routines'])('POST /api/org/:name/%s', (kind) => {
  const post = (extra?: object) =>
    dash.send('POST', `/api/org/acme/${kind}?dir=${q(other)}`, { [kind]: [] }, extra);
  const file = () => join(other, '.monomind', 'orgs', `acme-${kind}.json`);

  it('takes the human session', async () => {
    expect((await post()).status).toBe(403);
    expect(existsSync(file())).toBe(false);
    expect((await post(await human())).status).toBe(200);
    expect(existsSync(file())).toBe(true);
  }, 30_000);

  // reason: links the org directory with a symlink, which needs extra privileges on Windows
  it.skipIf(!posix)(
    'keeps to the path rule',
    async () => {
      const dir = join(homedir(), '.monomind', 'orgrt-operator', `hw-${process.pid}`);
      mkdirSync(dir, { recursive: true });
      try {
        rmSync(join(other, '.monomind', 'orgs'), { recursive: true });
        symlinkSync(dir, join(other, '.monomind', 'orgs'));
        expect((await post(await human())).status).not.toBe(200);
        expect(readdirSync(dir)).toEqual([]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    30_000,
  );
});

/** Spellings the route handlers accept. */
const SPELLINGS: Array<[string, string]> = [
  ['POST', '/api/org/acme/Config'],
  ['POST', '/api/org/acme/Gates/g1'],
  ['POST', '/api/org/acme/APPROVALS/r1'],
  ['POST', '/API/orgs/acme/chat'],
  ['POST', '/api/orgs/acme/Import'],
  ['POST', '/api/orgs/acme/COPY'],
  ['DELETE', '/api/Orgs/acme'],
  ['POST', '/api/org/acme/agent/lead/Avatar'],
  ['POST', '/api/org/acme/Agent/lead/config'],
  ['POST', '/api/org/acme/Goals'],
  ['POST', '/api/org/acme/ROUTINES'],
];

describe('route spellings', () => {
  it.each(SPELLINGS)(
    '%s %s',
    async (method, path) => {
      writeFileSync(join(other, '.monomind', 'orgs', 'acme.json'), '{"name":"acme","roles":[]}');
      const r = await dash.send(method, `${path}?dir=${q(other)}`, { goals: [], routines: [] });
      expect(r.status).toBe(403);
      expect(r.text).toContain('human');
      expect(readdirSync(join(other, '.monomind', 'orgs'))).toEqual(['acme.json']);
    },
    30_000,
  );
});

describe('POST /api/monograph-build-docs', () => {
  const build = (dir: string) => dash.send('POST', `/api/monograph-build-docs?dir=${q(dir)}`);

  it('accepts the served or a registered project only', async () => {
    writeFileSync(join(other, '.monomind', 'monograph.db'), '');
    const r = await build(other);
    expect(r.status).toBe(403);
    expect(readFileSync(join(other, '.monomind', 'monograph.db'), 'utf8')).toBe('');
    const { trustProjectDir } = await import('../ui/trusted-projects.mjs' as string);
    trustProjectDir(other);
    expect((await build(other)).status).toBe(202);
  }, 30_000);
});
