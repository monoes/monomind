/**
 * `monomind status` reports the project: MCP config, code graph freshness,
 * memory, orgs and what waits for the person — starting nothing but git.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { collectPending } from '../commands/org-observe-pending.js';
import { statusCommand } from '../commands/status.js';
import { getSystemStatus } from '../commands/status-system.js';
import { mkdtempSync } from './tmp-track.js';

const spawned = vi.hoisted((): string[] => []);
vi.mock('node:child_process', async (original) => {
  const real = await original<typeof import('node:child_process')>();
  const record =
    <T extends (...a: never[]) => unknown>(fn: T) =>
    (...args: Parameters<T>) => {
      spawned.push(String(args[0]));
      return fn(...args);
    };
  return {
    ...real,
    spawn: record(real.spawn as never),
    spawnSync: record(real.spawnSync as never),
    exec: record(real.exec as never),
    execSync: record(real.execSync as never),
    execFile: record(real.execFile as never),
    execFileSync: record(real.execFileSync as never),
    fork: record(real.fork as never),
  };
});

const SHA = 'a'.repeat(40);
let dir: string;
let home: string;
let before: string;
let out: string[];

function graphBuiltAt(commit: string, at = new Date(Date.now() - 5 * 60_000).toISOString()): void {
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
  const db = new DatabaseSync(join(dir, '.monomind', 'monograph.db'));
  db.exec('CREATE TABLE index_meta (key TEXT PRIMARY KEY, value TEXT)');
  const put = db.prepare('INSERT INTO index_meta VALUES (?, ?)');
  put.run('indexed_at', at);
  put.run('last_commit_hash', commit);
  db.close();
}

/** A git work tree as its files are, with no git run. */
function gitHeadAt(commit: string): void {
  mkdirSync(join(dir, '.git', 'refs', 'heads'), { recursive: true });
  writeFileSync(join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  writeFileSync(join(dir, '.git', 'refs', 'heads', 'main'), `${commit}\n`);
}

const status = async (flags: Record<string, unknown> = {}) =>
  statusCommand.action!({ args: [], flags: { _: [], ...flags }, cwd: dir, interactive: false });

/** The plain-text report, without color codes. */
async function text(): Promise<string> {
  out = [];
  await status();
  return out.join('\n').replace(/\x1b\[[0-9;]*m/g, '');
}

beforeEach(() => {
  before = process.cwd();
  dir = mkdtempSync(join(tmpdir(), 'status-project-'));
  home = mkdtempSync(join(tmpdir(), 'status-project-home-'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('MONOMIND_ORGRT_OPERATOR_DIR', join(home, 'operator'));
  vi.stubEnv('MONOMIND_CWD', dir);
  vi.stubEnv('CLAUDE_CONFIG_DIR', undefined);
  mkdirSync(join(dir, '.monomind'), { recursive: true });
  writeFileSync(join(dir, '.monomind', 'config.yaml'), 'version: 1\n');
  process.chdir(dir);
  out = [];
  for (const stream of [process.stdout, process.stderr])
    vi.spyOn(stream, 'write').mockImplementation((chunk: unknown) => {
      out.push(String(chunk));
      return true;
    });
  vi.spyOn(console, 'log').mockImplementation((...a) => {
    out.push(a.join(' '));
  });
});
afterEach(() => {
  process.chdir(before);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('monomind status', () => {
  it('shows an empty project without STOPPED or empty agent and task tables', async () => {
    const report = await text();

    expect(report).not.toContain('STOPPED');
    expect(report).not.toMatch(/^Agents/m);
    expect(report).not.toMatch(/^Tasks/m);
    expect(report).toMatch(/MCP config\s+No MCP config found/);
    expect(report).toMatch(/Code graph\s+not built/);
    expect(report).toMatch(/Memory\s+0 entries/);
    expect(report).toMatch(/Orgs\s+none/);
    expect(report).toMatch(/Waiting\s+nothing/);
    expect(report).toContain('System Resources');
  });

  it('shows the MCP config, the graph, the orgs and what waits', async () => {
    writeFileSync(
      join(dir, '.mcp.json'),
      JSON.stringify({ mcpServers: { monomind: { command: 'monomind', args: ['mcp', 'start'] } } }),
    );
    gitHeadAt(SHA);
    graphBuiltAt(SHA);
    mkdirSync(join(dir, '.monomind', 'orgs'));
    writeFileSync(
      join(dir, '.monomind', 'orgs', 'growth.json'),
      JSON.stringify({ name: 'growth', goal: 'g', roles: [{ id: 'boss', title: 'Boss' }] }),
    );

    const report = await text();

    expect(report).toMatch(/MCP config\s+1 servers \(monomind configured\)/);
    expect(report).toMatch(/Code graph\s+built 5m ago, at the current commit/);
    expect(report).toMatch(/Orgs\s+1 \(growth\)/);
    expect(report).toMatch(/Waiting\s+2 items — monomind org pending/);
  });

  it('says when HEAD has moved since the graph was built', async () => {
    gitHeadAt('b'.repeat(40));
    graphBuiltAt(SHA);

    expect(await text()).toMatch(/Code graph\s+built 5m ago; HEAD has moved since/);
  });

  it('keeps every JSON field and adds the project state', async () => {
    const res = await status({ format: 'json' });

    expect(res?.data).toMatchObject({
      initialized: true,
      running: false,
      agents: { total: 0 },
      mcp: { running: expect.any(Boolean), transport: expect.any(String) },
      memory: { entries: 0, backend: 'sqlite' },
      tasks: { total: 0, pending: 0, running: 0, completed: 0, failed: 0 },
      performance: { searchSpeed: 'not measured' },
      project: {
        mcpConfig: { status: 'warn', message: 'No MCP config found' },
        codeGraph: { state: 'missing', builtAt: null },
        orgs: { count: 0, names: [] },
        pending: { count: 0, byKind: {} },
      },
    });
  });

  it('still reports when the project cannot be read', async () => {
    // A file where the org directory belongs: listing it throws.
    writeFileSync(join(dir, '.monomind', 'orgs'), 'not a directory');

    const report = await text();

    expect(report).toContain('Project state could not be read');
    expect(report).toContain('System Resources');
    expect((await status({ format: 'json' }))?.data).toMatchObject({ project: null });
  });

  it('starts nothing but git to read the project', async () => {
    gitHeadAt(SHA);
    graphBuiltAt(SHA);
    writeFileSync(join(dir, '.mcp.json'), '{"mcpServers":{}}');
    mkdirSync(join(dir, '.monomind', 'orgs'));
    writeFileSync(join(dir, '.monomind', 'orgs', 'o.json'), '{"name":"o"}');
    spawned.length = 0;

    const { project } = await getSystemStatus(dir);

    expect(spawned.filter((cmd) => cmd !== 'git')).toEqual([]);
    // The same items `org pending` lists, the unapproved .mcp.json included.
    expect(project?.pending.count).toBe(collectPending(dir).length);
  });

  it('reads the MCP config of the directory it was asked about', async () => {
    const { getProjectState } = await import('../commands/status-project.js');
    writeFileSync(
      join(dir, '.mcp.json'),
      JSON.stringify({ mcpServers: { monomind: { command: 'monomind', args: ['mcp', 'start'] } } }),
    );
    process.chdir(home);

    expect((await getProjectState(dir)).mcpConfig.status).toBe('pass');
  });

  it('shows an unreadable graph date as unknown', async () => {
    graphBuiltAt(SHA, 'not-a-date');

    expect(await text()).toMatch(/Code graph\s+present, freshness unknown/);
    expect((await status({ format: 'json' }))?.data).toMatchObject({
      project: { codeGraph: { builtAt: null } },
    });
  });
});
