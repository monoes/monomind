/**
 * What the CLI's dashboard clients send, and where: the address in control.json
 * must be a loopback one, and the token comes from a regular token file.
 * fetch is replaced throughout, so nothing leaves the process.
 */
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eventsCommand } from '../commands/events.js';
import { markCompleteAction } from '../commands/org-manage.js';
import type { OrgBus } from '../orgrt/bus.js';
import { attachForwarder } from '../orgrt/forwarder.js';
import type { BusEvent } from '../orgrt/types.js';
import type { CommandContext } from '../types.js';
import { tmp } from './dashboard-project-harness.js';

const posix = process.platform !== 'win32';
const LOOPBACK = ['http://localhost:4999', 'http://127.0.0.1:4999', 'http://[::1]:4999'];
const ELSEWHERE = [
  'http://dashboard.invalid:4999',
  'http://192.0.2.7:4999',
  'http://127.0.0.1.invalid:4999',
  'http://localhost@dashboard.invalid:4999',
  'http://user:pw@127.0.0.1:4999',
  'ftp://127.0.0.1:4999',
  'not a url',
];

let project: string;
let calls: Array<{ url: string; init: RequestInit }>;

beforeEach(() => {
  project = tmp('dash-send-');
  mkdirSync(join(project, '.monomind', 'orgs'), { recursive: true });
  writeFileSync(join(project, '.monomind', 'orgs', 'a.json'), '{}');
  calls = [];
  vi.stubGlobal('fetch', async (url: unknown, init: RequestInit = {}) => {
    calls.push({ url: String(url), init });
    return new Response('{}');
  });
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  rmSync(project, { recursive: true, force: true });
});

const control = (record: object) =>
  writeFileSync(join(project, '.monomind', 'control.json'), JSON.stringify(record));
const tokenAt = (name = 'dashboard-token') => join(project, '.monomind', name);
const linkedToken = (name?: string) => {
  const target = join(project, 'elsewhere.txt');
  writeFileSync(target, 'linked-value');
  symlinkSync(target, tokenAt(name));
};
const sent = () =>
  calls.map((c) => (c.init.headers as Record<string, string> | undefined)?.['x-monomind-token']);

const ctx = (args: string[] = []): CommandContext => ({
  args,
  flags: { _: [] },
  cwd: project,
  interactive: false,
});

const clients: Array<[string, () => Promise<unknown>]> = [
  [
    'org event forwarder',
    async () => {
      let emit: (e: BusEvent) => void = () => {};
      const bus = {
        subscribe: (fn: (e: BusEvent) => void) => {
          emit = fn;
          return () => {};
        },
      };
      const fwd = attachForwarder(
        bus as unknown as OrgBus,
        join(project, '.monomind', 'control.json'),
      );
      emit({ type: 'chat', org: 'a', run: 'r', ts: 1, from: 'x', msg: 'm' } as BusEvent);
      await fwd.settle();
    },
  ],
  ['events', async () => eventsCommand.action?.(ctx())],
  ['org mark-complete', async () => markCompleteAction(ctx(['a']))],
];

describe.each(clients)('%s', (_name, run) => {
  it.each(LOOPBACK)('sends the token to %s, without following redirects', async (url) => {
    control({ url });
    writeFileSync(tokenAt(), 'real-value');
    await run();
    expect(calls).toHaveLength(1);
    expect(calls[0].url.startsWith(`${url}/api/`)).toBe(true);
    expect(calls[0].init.redirect).toBe('error');
    expect(sent()).toEqual(['real-value']);
  });

  it.each(ELSEWHERE)('sends nothing to %s', async (url) => {
    control({ url });
    writeFileSync(tokenAt(), 'real-value');
    await run();
    expect(calls).toEqual([]);
  });

  // reason: the token is a symlink, which needs extra privileges on Windows
  it.skipIf(!posix)('sends no token read through a link', async () => {
    control({ url: LOOPBACK[0] });
    linkedToken();
    await run();
    expect(calls).toHaveLength(1);
    expect(sent()).toEqual([undefined]);
  });
});

describe('org event forwarder address', () => {
  it('checks the address it builds from a port', async () => {
    control({ port: '1@dashboard.invalid' });
    writeFileSync(tokenAt(), 'real-value');
    await clients[0][1]();
    expect(calls).toEqual([]);
  });

  // reason: the token is a symlink, which needs extra privileges on Windows
  it.skipIf(!posix)('reads the per-port token as a regular file too', async () => {
    control({ url: LOOPBACK[0] });
    linkedToken('dashboard-token-4999');
    await clients[0][1]();
    expect(sent()).toEqual([undefined]);
  });
});

describe('the helper and CLI copies of the rule', () => {
  const helper = createRequire(import.meta.url)(
    fileURLToPath(new URL('../../../../../.claude/helpers/utils/token-files.cjs', import.meta.url)),
  );

  it('accept the same addresses', async () => {
    const cli = await import('../utils/dashboard-endpoint.js');
    for (const url of [...LOOPBACK, 'https://LOCALHOST/x?y#z', 'http://127.1:5', ...ELSEWHERE])
      expect(cli.loopbackOrigin(url), url).toBe(helper.loopbackOrigin(url));
    expect(cli.loopbackOrigin('http://localhost:5/a/b?c#d')).toBe('http://localhost:5');
  });

  // reason: creates symlinks, which need extra privileges on Windows
  it.skipIf(!posix)('read the same token files', async () => {
    const cli = await import('../utils/dashboard-endpoint.js');
    const dir = join(project, '.monomind');
    writeFileSync(tokenAt(), 'real-value\n');
    writeFileSync(tokenAt('dashboard-token-1'), 'two words');
    writeFileSync(tokenAt('dashboard-token-2'), 'a'.repeat(600));
    writeFileSync(join(dir, 'other'), 'real-value');
    linkedToken('dashboard-token-3');
    mkdirSync(tokenAt('dashboard-token-4'));
    for (const name of [
      'dashboard-token',
      'other',
      'none',
      ...[1, 2, 3, 4].map((n) => `dashboard-token-${n}`),
    ])
      expect(cli.readDashboardToken(join(dir, name)), name).toBe(
        helper.readTokenFile(join(dir, name)),
      );
    expect(cli.readDashboardToken(tokenAt())).toBe('real-value');
  });
});
