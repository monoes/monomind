/**
 * Files the dashboard serves and writes inside a project directory.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { startDashboard, tmp } from './dashboard-project-harness.js';

const posix = process.platform !== 'win32';
const q = encodeURIComponent;
const ORIGINAL = 'original\n';

let dir: string;
let outside: string;
let operatorFile: string;
let dash: Awaited<ReturnType<typeof startDashboard>>;

beforeEach(async () => {
  dir = tmp('dash-files-srv-');
  outside = tmp('dash-files-out-');
  mkdirSync(join(dir, '.monomind', 'orgs', 'acme'), { recursive: true });
  const operatorDir = join(homedir(), '.monomind', 'orgrt-operator');
  mkdirSync(operatorDir, { recursive: true });
  operatorFile = join(operatorDir, `dash-files-${process.pid}.json`);
  writeFileSync(operatorFile, '{"fixture":"FIXTURE-CONTENT"}');
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  dash = await startDashboard(dir);
});

afterEach(() => {
  dash.close();
  vi.restoreAllMocks();
  rmSync(operatorFile, { force: true });
  rmSync(dir, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

/** A link at `at` to a file elsewhere; returns that file. */
function linkOut(at: string, content = ORIGINAL) {
  const target = join(outside, `target-${Math.random().toString(36).slice(2)}`);
  writeFileSync(target, content);
  mkdirSync(join(at, '..'), { recursive: true });
  rmSync(at, { force: true });
  symlinkSync(target, at);
  return target;
}

// reason: creates symlinks, which need extra privileges on Windows
describe.skipIf(!posix)('GET /api/file-content', () => {
  const read = (base: string, file: string) =>
    dash.send('GET', `/api/file-content?dir=${q(base)}&path=${q(file)}`);

  it('serves an ordinary file under .monomind', async () => {
    writeFileSync(join(dir, '.monomind', 'note.md'), 'hello');
    const r = await read(dir, join(dir, '.monomind', 'note.md'));
    expect(r).toEqual({ status: 200, text: 'hello' });
  }, 30_000);

  it('serves project content only', async () => {
    for (const [base, file] of [
      [homedir(), operatorFile],
      [dir, join(dir, '.monomind', 'dashboard-token')],
    ]) {
      const r = await read(base, file);
      expect(r.status, file).toBe(403);
    }
  }, 30_000);

  it('applies its path rule to the resolved path', async () => {
    const at = join(dir, '.monomind', 'link.txt');
    linkOut(at, 'OUTSIDE');
    const r = await read(dir, at);
    expect(r.status).toBe(403);
    expect(r.text).not.toContain('OUTSIDE');
  }, 30_000);

  it('applies the same rule when .monomind is a link', async () => {
    const proj = join(outside, 'proj');
    mkdirSync(proj);
    symlinkSync(join(homedir(), '.monomind', 'orgrt-operator'), join(proj, '.monomind'));
    const r = await read(proj, join(proj, '.monomind', `dash-files-${process.pid}.json`));
    expect(r.status).toBe(403);
  }, 30_000);
});

// reason: links the org directory with a symlink, which needs extra privileges on Windows
describe.skipIf(!posix)('GET /api/org/:name/artifact', () => {
  it('resolves the org directory before serving', async () => {
    const at = join(dir, '.monomind', 'orgs', 'linked');
    symlinkSync(join(homedir(), '.monomind', 'orgrt-operator'), at);
    const file = join(at, `dash-files-${process.pid}.json`);
    const r = await dash.send('GET', `/api/org/linked/artifact?path=${q(file)}`);
    expect(r.status).toBe(403);
    expect(r.text).not.toContain('FIXTURE-CONTENT');
  }, 30_000);
});

// reason: event and stop paths are symlinks, which need extra privileges on Windows
describe.skipIf(!posix)('dashboard writes inside a project', () => {
  const event = (extra: object = {}) =>
    dash.send('POST', '/api/mastermind/event', {
      type: 'session:start',
      session: 's1',
      org: 'acme',
      runId: 'r1',
      ...extra,
    });

  it('event files are written as regular files', async () => {
    const targets = [
      'data/mastermind-events.jsonl',
      'data/known-projects.json',
      'data/mastermind-sessions.json',
      'data/sessions/s1.jsonl',
      'data/sessions/_index.json',
      '.monomind/orgs/acme/runs/r1.jsonl',
      '.monomind/capture/active-run.json',
      '.monomind/capture/active-session.json',
    ].map((rel) => [rel, linkOut(join(dir, rel))]);
    expect((await event()).status).toBe(200);
    await event({ type: 'org:start' });
    await new Promise((r) => setTimeout(r, 300));
    for (const [rel, target] of targets) expect(readFileSync(target, 'utf8'), rel).toBe(ORIGINAL);
  }, 30_000);

  it('an ordinary event is still written', async () => {
    expect((await event()).status).toBe(200);
    await vi.waitFor(() => {
      for (const rel of [
        'data/mastermind-events.jsonl',
        'data/sessions/s1.jsonl',
        '.monomind/orgs/acme/runs/r1.jsonl',
      ])
        expect(readFileSync(join(dir, rel), 'utf8'), rel).toContain('session:start');
    });
  }, 30_000);

  it('stop files are written as regular files', async () => {
    const stop = linkOut(join(dir, '.monomind', 'orgs', 'acme', 'stop'));
    const loop = linkOut(join(dir, '.monomind', 'loops', 'loop-abc.stop'));
    expect((await dash.send('POST', '/api/orgs/acme/stop')).status).toBe(200);
    await dash.send('POST', '/api/loops/stop', { id: 'loop-abc' });
    expect(readFileSync(stop, 'utf8')).toBe(ORIGINAL);
    expect(readFileSync(loop, 'utf8')).toBe(ORIGINAL);
  }, 30_000);
});

// reason: creates symlinks, which need extra privileges on Windows
describe.skipIf(!posix)('passing a new dashboard token to paired projects', () => {
  const pair = (name: string) => {
    const proj = join(outside, name);
    mkdirSync(join(proj, '.monomind'), { recursive: true });
    writeFileSync(
      join(proj, '.monomind', 'control.json'),
      JSON.stringify({ url: 'http://localhost:4999' }),
    );
    return proj;
  };

  it('goes to registered projects, into regular files', async () => {
    const { createDashboardTokenManager } = await import(
      '../ui/server-dashboard-token.mjs' as string
    );
    const { trustProjectDir } = await import('../ui/trusted-projects.mjs' as string);
    const listedOnly = pair('listed-only');
    const registered = pair('registered');
    trustProjectDir(registered);
    const tokenTarget = linkOut(join(registered, '.monomind', 'dashboard-token'));
    const ignoreTarget = linkOut(join(registered, '.monomind', '.gitignore'));
    mkdirSync(join(dir, 'data'), { recursive: true });
    writeFileSync(
      join(dir, 'data', 'known-projects.json'),
      JSON.stringify([listedOnly, registered]),
    );
    createDashboardTokenManager({
      projectDir: dir,
      dashboardAuthValue: 'fixture-value',
    }).propagateDashboardToken(4999);
    expect(existsSync(join(listedOnly, '.monomind', 'dashboard-token'))).toBe(false);
    expect(readFileSync(join(registered, '.monomind', 'dashboard-token'), 'utf8')).toBe(
      'fixture-value',
    );
    expect(readFileSync(tokenTarget, 'utf8')).toBe(ORIGINAL);
    expect(readFileSync(ignoreTarget, 'utf8')).toBe(ORIGINAL);
  });

  it('goes to a project whose .monomind is a directory', async () => {
    const { createDashboardTokenManager } = await import(
      '../ui/server-dashboard-token.mjs' as string
    );
    const { trustProjectDir } = await import('../ui/trusted-projects.mjs' as string);
    const elsewhere = pair('elsewhere');
    const proj = join(outside, 'linked-state');
    mkdirSync(proj);
    symlinkSync(join(elsewhere, '.monomind'), join(proj, '.monomind'));
    trustProjectDir(proj);
    mkdirSync(join(dir, 'data'), { recursive: true });
    writeFileSync(join(dir, 'data', 'known-projects.json'), JSON.stringify([proj]));
    createDashboardTokenManager({
      projectDir: dir,
      dashboardAuthValue: 'fixture-value',
    }).propagateDashboardToken(4999);
    expect(existsSync(join(elsewhere, '.monomind', 'dashboard-token'))).toBe(false);
  });
});
