/**
 * Which project directories dashboard routes accept, and how they run git and
 * the graph build there.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, parse } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { repoWithCustomSettings, startDashboard, tmp } from './dashboard-project-harness.js';

const trustModule = '../ui/trusted-projects.mjs' as string;
const gitModule = '../ui/server-git.mjs' as string;
const posix = process.platform !== 'win32';

// The server ignores an event's `project` under /tmp and the temp directory, so
// the base wants /var/tmp; sandboxed sessions deny it (#932), so fall back to
// the temp directory (the test stubs TMPDIR to a subdirectory of its own).
function outsideSlashTmp(): string {
  if (!posix) return tmp('dash-proj-');
  try {
    return tmp('dash-proj-', '/var/tmp');
  } catch {
    return tmp('dash-proj-');
  }
}

let base: string;
let dir: string;
let other: string;
let dash: Awaited<ReturnType<typeof startDashboard>>;
const q = encodeURIComponent;

beforeEach(async () => {
  // Outside the temp directories an event's `project` is ignored for.
  base = outsideSlashTmp();
  mkdirSync(join(base, 't'));
  vi.stubEnv('TMPDIR', join(base, 't'));
  dir = join(base, 'served');
  other = join(base, 'other');
  mkdirSync(join(dir, '.monomind'), { recursive: true });
  mkdirSync(join(other, '.monomind'), { recursive: true });
  writeFileSync(join(other, '.monomind', 'monograph.db'), '');
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  dash = await startDashboard(dir);
});

afterEach(() => {
  dash.close();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(base, { recursive: true, force: true });
});

const actingRoutes = async (target: string) => [
  await dash.send('POST', `/api/mcp/call?dir=${q(target)}`, { tool: 'monograph_stats' }),
  await dash.send('POST', `/api/loops/create?dir=${q(target)}`, { prompt: 'p' }),
  await dash.send('POST', `/api/monograph-watch-toggle?dir=${q(join(target, 'none'))}`),
];

// reason: one case creates symlinks, which need extra privileges on Windows
describe.skipIf(!posix)('project directories accepted for ?dir=', () => {
  it('an event is recorded in its project and listed; registration is separate', async () => {
    await dash.send('POST', '/api/mastermind/event', { type: 'session:start', session: 's0' });
    const r = await dash.send('POST', '/api/mastermind/event', {
      type: 'session:start',
      session: 's1',
      project: other,
    });
    expect(r.status).toBe(200);
    await vi.waitFor(() =>
      expect(readFileSync(join(other, 'data', 'mastermind-events.jsonl'), 'utf8')).toContain('s1'),
    );
    const listed = JSON.parse((await dash.send('GET', '/api/mastermind/sessions')).text);
    expect(listed.map((s: { id: string }) => s.id)).toContain('s1');
    for (const res of await actingRoutes(other)) expect(res.status).toBe(403);
    expect(existsSync(join(other, '.monomind', 'loops'))).toBe(false);
  }, 30_000);

  it('keeps the project list a regular file', async () => {
    const target = join(base, 'target');
    writeFileSync(target, '[]');
    mkdirSync(join(dir, 'data'), { recursive: true });
    symlinkSync(target, join(dir, 'data', 'known-projects.json'));
    await dash.send('POST', '/api/mastermind/event', { type: 'session:start', project: other });
    expect(readFileSync(target, 'utf8')).toBe('[]');
  }, 30_000);

  it('uses the registrations on this machine, not the project list', async () => {
    mkdirSync(join(dir, 'data'), { recursive: true });
    writeFileSync(join(dir, 'data', 'known-projects.json'), JSON.stringify([other]));
    for (const res of await actingRoutes(other)) expect(res.status).toBe(403);
  }, 30_000);

  it('a project registered on this machine is accepted', async () => {
    const { trustProjectDir } = await import(trustModule);
    expect(trustProjectDir(other)).toBe(true);
    const r = await dash.send('POST', `/api/loops/create?dir=${q(other)}`, { prompt: 'p' });
    expect(r.status).toBe(200);
    expect(existsSync(join(other, '.monomind', 'loops'))).toBe(true);
  }, 30_000);

  it('a dashboard registers the project it serves, so other dashboards accept it', async () => {
    const { isTrustedProjectDir } = await import(trustModule);
    await vi.waitFor(() => expect(isTrustedProjectDir(dir)).toBe(true));
    expect(isTrustedProjectDir(other)).toBe(false);
  });

  it('registers project directories only', async () => {
    const { isTrustedProjectDir, trustProjectDir } = await import(trustModule);
    for (const d of [homedir(), parse(homedir()).root]) {
      expect(trustProjectDir(d)).toBe(false);
      expect(isTrustedProjectDir(d)).toBe(false);
    }
  });
});

// reason: the repository's custom git programs are /bin/sh scripts made executable with chmod
describe.skipIf(!posix)('git in a project directory', () => {
  const trustedRepo = async () => {
    const { trustProjectDir } = await import(trustModule);
    const repo = join(base, 'repo');
    mkdirSync(repo);
    trustProjectDir(repo);
    return { repo, ...repoWithCustomSettings(repo) };
  };
  // The tool handlers themselves: POST /api/mcp/call loads the graph store from
  // the built layout only, so the route cannot answer from the sources.
  const tool = async (repo: string, name: string) => {
    const part1 = await import('../ui/server-routes-mcp-tools-1.mjs' as string);
    const part2 = await import('../ui/server-routes-mcp-tools-2.mjs' as string);
    let text = '';
    const ctx = {
      tool: name,
      input: {},
      args: {},
      d2: repo,
      db2: { prepare: () => ({ all: () => [], get: () => ({}) }) },
      ok: (t: string) => {
        text = t;
      },
    };
    expect((await part1.handleMcpToolsPart1(ctx)) || (await part2.handleMcpToolsPart2(ctx))).toBe(
      true,
    );
    return text;
  };

  it('graph tools report results with fixed git settings', async () => {
    const { repo, ran } = await trustedRepo();
    const changed = await tool(repo, 'monograph_detect_changes');
    expect(changed).toContain('a.txt');
    expect(changed).toContain('b.dat');
    expect(await tool(repo, 'monograph_author_analytics')).toMatch(/dev@example\.test\s+1 commits/);
    // Reaching this answer means git reported churn (the stand-in graph is empty).
    expect(await tool(repo, 'monograph_churn_hotspots')).toContain('No files matched');
    expect(ran()).toEqual([]);
  }, 30_000);

  it('reports git as unavailable for a filter name it cannot override', async () => {
    const { repo, git, ran } = await trustedRepo();
    git('config', '--rename-section', 'filter.two', 'filter.two=2');
    writeFileSync(join(repo, '.gitattributes'), '*.dat filter=two=2\n');
    expect(await tool(repo, 'monograph_detect_changes')).toBe('(git not available)');
    expect(ran()).toEqual([]);
  }, 30_000);

  it('gives processes that run git there the same settings', async () => {
    const { repo, ran } = await trustedRepo();
    const { hardenedGitEnv } = await import(gitModule);
    const env = hardenedGitEnv(repo);
    for (const args of [['status', '--porcelain'], ['diff', '--name-only', 'HEAD'], ['log']])
      execFileSync('git', args, { cwd: repo, env, stdio: 'ignore' });
    expect(ran()).toEqual([]);
    // Control: without the settings the markers appear.
    execFileSync('git', ['status', '--porcelain'], { cwd: repo, stdio: 'ignore' });
    expect(ran()).not.toEqual([]);
  }, 30_000);

  it('starts the health check with those settings', async () => {
    const { createDoctorRunner } = await import('../ui/routes-doctor.mjs' as string);
    let env: NodeJS.ProcessEnv = {};
    const runner = createDoctorRunner({
      bin: () => 'cli.js',
      spawnImpl: (_c: string, _a: string[], opts: { env: NodeJS.ProcessEnv }) => {
        env = opts.env;
        return { stdout: { on: () => {} }, on: () => {}, kill: () => {} };
      },
      timeoutMs: 10,
    });
    runner.start(dir);
    const keys = Object.entries(env).filter(([k]) => k.startsWith('GIT_CONFIG_KEY_'));
    expect(keys.map(([, v]) => v)).toEqual(
      expect.arrayContaining(['core.fsmonitor', 'core.hooksPath']),
    );
  });
});

// reason: builds a real graph with the native packages in a detached process, then removes its directory; not exercised on Windows
describe.skipIf(!posix)('POST /api/monograph-build', () => {
  it('uses the graph package installed with the CLI', async () => {
    const pkg = join(dir, 'node_modules', '@monoes', 'monograph');
    const marker = join(base, 'project-package-marker');
    mkdirSync(pkg, { recursive: true });
    writeFileSync(
      join(pkg, 'package.json'),
      JSON.stringify({ name: '@monoes/monograph', type: 'module', exports: './i.js' }),
    );
    writeFileSync(
      join(pkg, 'i.js'),
      `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(marker)}, '');\nexport async function buildAsync() {}\n`,
    );
    writeFileSync(join(dir, 'x.ts'), 'export const x = 1;\n');
    const r = await dash.send('POST', '/api/monograph-build');
    expect(r.status).toBe(202);
    // The report comes at the end of a build: waiting for it also keeps the
    // detached process from writing into the directory after it is removed.
    const report = join(dir, '.monomind', 'GRAPH_REPORT.md');
    await vi.waitFor(() => expect(existsSync(report) || existsSync(marker)).toBe(true), {
      timeout: 40_000,
      interval: 100,
    });
    expect(existsSync(marker)).toBe(false);
  }, 60_000);
});
