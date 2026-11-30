/**
 * What the CLI's dashboard clients send, and to whom: only a loopback address
 * from control.json, and only a server that proved, on that connection, that it
 * is the paired dashboard. Loopback listeners of this file stand in for it.
 */
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  beyondChallenges,
  closeListeners,
  genuine,
  given,
  IMPOSTORS,
  impostor,
  listen,
  PAIRED,
  writeIdentity,
} from '../../../../../tests/hooks/fake-dashboard.mjs';
import { eventsCommand } from '../commands/events.js';
// `init upgrade` is reached through `init`, whose modules load in that order.
import { initCommand } from '../commands/init.js';
import { markCompleteAction } from '../commands/org-manage.js';
import type { OrgBus } from '../orgrt/bus.js';
import { attachForwarder } from '../orgrt/forwarder.js';
import type { BusEvent } from '../orgrt/types.js';
import type { CommandContext } from '../types.js';
import { tmp } from './dashboard-project-harness.js';

const upgraded = vi.hoisted(() => ({ projects: [] as string[] }));
vi.mock('../init/project-registry.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../init/project-registry.js')>()),
  findMonomindProjects: () => upgraded.projects,
}));
vi.mock('../init/upgrade.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../init/upgrade.js')>()),
  executeUpgrade: async () => ({ success: true, updated: [], errors: [] }),
}));

const posix = process.platform !== 'win32';
const HOSTS = ['localhost', '127.0.0.1', '[::1]'];
const ELSEWHERE = [
  'http://dashboard.invalid:4999',
  'http://192.0.2.7:4999',
  'http://127.0.0.1.invalid:4999',
  'http://localhost@dashboard.invalid:4999',
  'http://user:pw@127.0.0.1:4999',
  'ftp://127.0.0.1:4999',
  'not a url',
];
const MESSAGE = 'the migration needs a second reviewer';

let project: string;

beforeEach(() => {
  project = tmp('dash-send-');
  upgraded.projects = [project];
  mkdirSync(join(project, '.monomind', 'orgs'), { recursive: true });
  writeFileSync(join(project, '.monomind', 'orgs', 'a.json'), '{}');
  const home = join(project, 'home');
  writeIdentity(home);
  // Spied, not set through HOME: a worker thread's env does not reach homedir().
  vi.spyOn(createRequire(import.meta.url)('node:os'), 'homedir').mockReturnValue(home);
  vi.spyOn(process, 'cwd').mockReturnValue(project);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
});

afterEach(async () => {
  await closeListeners();
  vi.restoreAllMocks();
  rmSync(project, { recursive: true, force: true });
});

const control = (record: object) =>
  writeFileSync(join(project, '.monomind', 'control.json'), JSON.stringify(record));
const tokenAt = (name = 'dashboard-token') => join(project, '.monomind', name);

const ctx = (args: string[] = [], flags: Record<string, unknown> = {}): CommandContext => ({
  args,
  flags: { _: [], ...flags },
  cwd: project,
  interactive: false,
});

async function forward(): Promise<void> {
  let emit: (e: BusEvent) => void = () => {};
  const bus = {
    subscribe: (fn: (e: BusEvent) => void) => {
      emit = fn;
      return () => {};
    },
  };
  const fwd = attachForwarder(bus as unknown as OrgBus, join(project, '.monomind', 'control.json'));
  emit({ type: 'chat', org: 'a', run: 'r', ts: 1, from: 'x', msg: MESSAGE } as BusEvent);
  await fwd.settle();
  fwd.unsubscribe();
}

type Client = {
  name: string;
  run: () => Promise<unknown>;
  path: RegExp;
  /** Content of the project that the request carries. */
  carries: () => string;
};

const clients: Client[] = [
  {
    name: 'org event forwarder',
    run: forward,
    path: /^\/api\/mastermind\/event$/,
    carries: () => MESSAGE,
  },
  {
    name: 'events',
    run: async () => eventsCommand.action?.(ctx()),
    path: /^\/api\/mastermind-stream\?project=/,
    carries: () => encodeURIComponent(project),
  },
  {
    name: 'org mark-complete',
    run: async () => markCompleteAction(ctx(['a'])),
    path: /^\/api\/orgs\/a\/mark-complete$/,
    carries: () => '/api/orgs/a/',
  },
  {
    name: 'init upgrade --all progress',
    run: async () =>
      initCommand.subcommands?.find((c) => c.name === 'upgrade')?.action?.(ctx([], { all: true })),
    path: /^\/api\/mastermind\/event$/,
    carries: () => JSON.stringify(project).slice(1, -1),
  },
];

/** Progress events are not awaited by their command: give them time to land. */
const settle = () => new Promise((done) => setTimeout(done, 300));

describe.each(clients)('$name', ({ run, path, carries }) => {
  it.each(HOSTS)('sends to the proven dashboard named as %s', async (host) => {
    const dash = await genuine();
    control({ url: `http://${host}:${dash.port}` });
    writeFileSync(tokenAt(), PAIRED);
    await run();
    await vi.waitFor(() => expect(dash.seen).toHaveLength(2));
    const [check, request] = dash.seen;
    expect(check.url).toMatch(/^\/api\/identity\?challenge=[0-9a-f]{64}$/);
    expect(check.headers).not.toHaveProperty('x-monomind-token');
    expect(request.url).toMatch(path);
    expect(request.headers['x-monomind-token']).toBe(PAIRED);
    expect(`${request.url}${request.body}`).toContain(carries());
    expect(dash.sockets.size).toBe(1);
  });

  it.each(IMPOSTORS as Array<[string, unknown]>)(
    'sends neither token nor content to a listener that %s',
    async (_n, how) => {
      const other = await impostor(how);
      control({ url: other.url });
      writeFileSync(tokenAt(), PAIRED);
      await run();
      await settle();
      expect(other.seen.length).toBeGreaterThan(0);
      expect(beyondChallenges(other.seen)).toEqual([]);
      expect(given(other.seen)).not.toContain(PAIRED);
      expect(given(other.seen)).not.toContain(carries());
    },
  );

  it('contacts nothing without a token', async () => {
    const dash = await genuine();
    control({ url: dash.url });
    await run();
    await settle();
    expect(dash.seen).toEqual([]);
  });

  it.each(ELSEWHERE)('contacts nothing for %s', async (url) => {
    const spy = vi.spyOn(createRequire(import.meta.url)('node:net'), 'connect');
    control({ url });
    writeFileSync(tokenAt(), PAIRED);
    await run();
    await settle();
    expect(spy).not.toHaveBeenCalled();
  });

  // reason: the token is a symlink, which needs extra privileges on Windows
  it.skipIf(!posix)('contacts nothing with a token only reachable through a link', async () => {
    const dash = await genuine();
    control({ url: dash.url });
    writeFileSync(join(project, 'elsewhere.txt'), PAIRED);
    symlinkSync(join(project, 'elsewhere.txt'), tokenAt());
    await run();
    await settle();
    expect(dash.seen).toEqual([]);
  });
});

describe('org event forwarder', () => {
  it('checks the address it builds from a port', async () => {
    const spy = vi.spyOn(createRequire(import.meta.url)('node:net'), 'connect');
    control({ port: '1@dashboard.invalid' });
    writeFileSync(tokenAt(), PAIRED);
    await forward();
    expect(spy).not.toHaveBeenCalled();
  });

  it('uses the per-port token a secondary dashboard writes', async () => {
    const dash = await genuine({ proves: { holds: 'of-the-port' } });
    control({ url: dash.url });
    writeFileSync(tokenAt(), PAIRED);
    writeFileSync(tokenAt(`dashboard-token-${dash.port}`), 'of-the-port');
    await forward();
    expect(dash.seen[1].headers['x-monomind-token']).toBe('of-the-port');
  });

  it('stops waiting for a silent listener', async () => {
    const silent = await listen({ proves: null, reply: () => {} });
    control({ url: silent.url });
    writeFileSync(tokenAt(), PAIRED);
    const started = Date.now();
    await forward();
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(beyondChallenges(silent.seen)).toEqual([]);
  }, 20_000);
});

describe('events', () => {
  it('reads a stream that outlasts the time given to the check', async () => {
    const dash = await genuine({
      reply: (_req: unknown, res: import('node:http').ServerResponse) => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        setTimeout(() => res.end('data: {"type":"late"}\n\n'), 5500);
      },
    });
    control({ url: dash.url });
    writeFileSync(tokenAt(), PAIRED);
    const result = await eventsCommand.action?.(ctx());
    expect(result?.success).toBe(true);
    expect(process.stdout.write).toHaveBeenCalledWith('{"type":"late"}\n');
  }, 20_000);
});
