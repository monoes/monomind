// packages/@monomind/cli/__tests__/orgrt/forwarder-backlog.test.ts
//
// (a) control.json, which other processes read, is written atomically.
// (b) A live but hung dashboard must not grow the forward backlog for the
//     whole run: beyond a cap, events are dropped and counted.
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  closeListeners,
  genuine,
  PAIRED,
  writeIdentity,
} from '../../../../../tests/hooks/fake-dashboard.mjs';
import { mkdtempSync } from '../../src/__tests__/tmp-track.js';

vi.mock('../../src/shared/json-file.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/shared/json-file.js')>();
  return { ...real, writeJsonFileAtomic: vi.fn(real.writeJsonFileAtomic) };
});
vi.mock('../../src/orgrt/dashboard-health.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/orgrt/dashboard-health.js')>();
  return { ...real, findProjectDashboard: vi.fn(async () => null) };
});

const { writeJsonFileAtomic } = await import('../../src/shared/json-file.js');
const { findProjectDashboard } = await import('../../src/orgrt/dashboard-health.js');
const { attachForwarder, MAX_PENDING_FORWARDS } = await import('../../src/orgrt/forwarder.js');
const { OrgBus } = await import('../../src/orgrt/bus.js');

const probe = () => ({ isPidAlive: () => true, procInfo: () => null, exists: () => true, version: '9.9.9' });

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await closeListeners();
});

describe('forwarder control.json write', () => {
  it('writes control.json through writeJsonFileAtomic, compact as before', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('MONOMIND_CONTROL_NO_SPAWN', '');
    vi.mocked(findProjectDashboard).mockResolvedValueOnce({ pid: 4242, port: 4999 } as never);
    const root = mkdtempSync(join(tmpdir(), 'fwd-ctl-o2-'));
    const ctl = join(root, 'control.json');
    const bus = new OrgBus('o', 'r', root);
    const done = attachForwarder(bus, ctl, probe());
    bus.emit({ type: 'chat', from: 'boss', msg: 'hi' });
    await done.settle();
    done.unsubscribe();
    expect(writeJsonFileAtomic).toHaveBeenCalledWith(ctl, expect.objectContaining({ pid: 4242, port: 4999 }), false);
    const raw = readFileSync(ctl, 'utf8');
    expect(raw).toBe(JSON.stringify(JSON.parse(raw)));
  });
});

describe('forwarder backlog cap', () => {
  it('drops events beyond the cap while the dashboard hangs, and logs start and total', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    // The user's dashboard, holding every answer until released.
    const dash = await genuine({
      reply: (_req: unknown, res: import('node:http').ServerResponse) => {
        void gate.then(() => res.end('{}'));
      },
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const root = mkdtempSync(join(tmpdir(), 'fwd-cap-o2-'));
    writeFileSync(join(root, 'control.json'), JSON.stringify({ pid: process.pid, port: dash.port, url: dash.url }));
    writeFileSync(join(root, 'dashboard-token'), PAIRED);
    writeIdentity(root);
    // Spied, not set through HOME: a worker thread's env does not reach homedir().
    vi.spyOn(createRequire(import.meta.url)('node:os'), 'homedir').mockReturnValue(root);
    const bus = new OrgBus('o', 'r', root);
    const done = attachForwarder(bus, join(root, 'control.json'), probe());

    for (let i = 0; i < 5000; i++) bus.emit({ type: 'chat', from: 'boss', msg: `m${i}` });
    expect(done.pending()).toBeLessThanOrEqual(MAX_PENDING_FORWARDS);
    expect(done.dropped()).toBe(5000 - MAX_PENDING_FORWARDS);
    expect(warn).toHaveBeenCalledTimes(1);

    release();
    await done.settle();
    done.unsubscribe();
    expect(done.pending()).toBe(0);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(String(warn.mock.calls[1][0])).toContain(String(5000 - MAX_PENDING_FORWARDS));
  });
});
