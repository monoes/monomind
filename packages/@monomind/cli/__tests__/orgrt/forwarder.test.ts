// packages/@monomind/cli/__tests__/orgrt/forwarder.test.ts
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import {
  closeListeners,
  genuine,
  PAIRED,
  writeIdentity,
} from '../../../../../tests/hooks/fake-dashboard.mjs';
import { mkdtempSync } from '../../src/__tests__/tmp-track.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OrgBus } from '../../src/orgrt/bus.js';
import { attachForwarder, translate, companionEvents } from '../../src/orgrt/forwarder.js';
import type { BusEvent } from '../../src/orgrt/types.js';

/**
 * `done.settle()` resolves once the forwarder's fire-and-forget POST chain
 * finishes — including when a request timed out and was silently swallowed
 * (attachForwarder is deliberately best-effort: a slow/dead dashboard must
 * never block or crash the org, see forwarder.ts's `post()`). Under heavy
 * parallel test-suite load the in-process HTTP round trip can occasionally
 * take longer than usual without ever truly failing, so poll briefly for
 * delivery instead of trusting settle() alone to mean "arrived." A genuine
 * non-delivery still fails the assertion that follows — this only adds
 * tolerance for slowness, not for an event that never arrives.
 */
async function waitForReceived(received: unknown[], minLength: number): Promise<void> {
  const deadline = Date.now() + 2000;
  while (received.length < minLength && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** A root whose control.json points at `port`, holding `held` as its token. */
function pairedRoot(prefix: string, port: number, record: object = {}, held = PAIRED): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  writeFileSync(join(root, 'control.json'),
    JSON.stringify({ pid: 1, port, url: `http://127.0.0.1:${port}`, ...record }));
  writeFileSync(join(root, 'dashboard-token'), held);
  return root;
}

/** The user's dashboard, recording the events posted to it. */
async function recordingDashboard(holds = PAIRED) {
  const events: any[] = [];
  const dash = await genuine({
    proves: { holds },
    reply: (req: any, res: any, body: string) => {
      events.push({ url: req.url, auth: req.headers['x-monomind-token'], body: JSON.parse(body) });
      res.end('{}');
    },
  });
  return { port: dash.port as number, events };
}

describe('attachForwarder', () => {
  beforeEach(() => {
    const home = mkdtempSync(join(tmpdir(), 'fwd-home-'));
    writeIdentity(home);
    // Spied, not set through HOME: a worker thread's env does not reach homedir().
    vi.spyOn(createRequire(import.meta.url)('node:os'), 'homedir').mockReturnValue(home);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await closeListeners();
  });

  it('POSTs each bus event to /api/mastermind/event, mapped to mastermind shape', async () => {
    const { port, events: received } = await recordingDashboard();
    // control.json points at our fake server
    const root = pairedRoot('fwd-', port);

    const bus = new OrgBus('fwd-org', 'run-9', root);
    const done = attachForwarder(bus, join(root, 'control.json'));
    bus.emit({ type: 'message', from: 'boss', to: 'coder', msg: 'go', subject: 's' });
    await done.settle();
    await waitForReceived(received, 1);

    expect(received).toHaveLength(1);
    expect(received[0].url).toBe('/api/mastermind/event');
    // dashboard-native shape: Chat tab renders org:comms; run routing needs org+runId
    expect(received[0].body.type).toBe('org:comms');
    expect(received[0].body.org).toBe('fwd-org');
    expect(received[0].body.runId).toBe('run-9');
    expect(received[0].body.from).toBe('boss');
    expect(received[0].body.to).toBe('coder');
    expect(received[0].body.msg).toBe('[s] go');
  });

  it('translates every bus event kind into the dashboard vocabulary', () => {
    const mk = (p: Partial<BusEvent>): BusEvent =>
      ({ id: '1', ts: 5, org: 'o', run: 'r', type: 'status', ...p } as BusEvent);

    expect(translate(mk({ type: 'chat', from: 'boss', msg: 'hi' })))
      .toMatchObject({ type: 'org:comms', from: 'boss', to: 'all', msg: 'hi', org: 'o', runId: 'r' });
    expect(translate(mk({ type: 'xorg', from: 'o:boss', to: 'p:boss', subject: 'fyi', msg: 'x' })))
      .toMatchObject({ type: 'org:comms', to: 'p:boss', msg: '[fyi] x' });
    expect(translate(mk({ type: 'asset', from: 'coder', path: '/w/out/report.md' })))
      .toMatchObject({ type: 'org:artifact', artifact: { label: 'report.md', path: '/w/out/report.md' } });
    expect(translate(mk({ type: 'asset', from: 'coder', path: '/w/out/report.md', data: { content: '# v2' } })))
      .toMatchObject({ type: 'org:artifact', artifact: { label: 'report.md', content: '# v2' } });
    expect(translate(mk({ msg: 'org started (2 agents)', data: { goal: 'g' } })))
      .toMatchObject({ type: 'org:start', goal: 'g' });
    expect(translate(mk({ msg: 'org stopped' }))).toMatchObject({ type: 'org:complete' });
    expect(translate(mk({ msg: 'session starting', from: 'coder' })))
      .toMatchObject({ type: 'org:agent:online', role: 'coder' });
    expect(translate(mk({ msg: 'session ended', from: 'coder' })))
      .toMatchObject({ type: 'org:agent:offline', from: 'coder' });
    expect(translate(mk({ msg: 'token budget exhausted — closing session', from: 'coder' })))
      .toMatchObject({ type: 'org:checkpoint', progress: expect.stringContaining('budget') });
    expect(translate(mk({ type: 'tool', from: 'coder', tool: 'Bash', decision: 'deny' })))
      .toMatchObject({ type: 'org:tool', decision: 'deny', runId: 'r' });
    expect(translate(mk({ type: 'usage', from: 'boss', data: { tokens: 5 } })))
      .toMatchObject({ type: 'org:usage' });
    expect(translate(mk({ type: 'question', from: 'coder', data: { questionId: 'q1', question: 'proceed with X or Y?' } })))
      .toMatchObject({ type: 'org:question', from: 'coder', questionId: 'q1', question: 'proceed with X or Y?' });
  });

  it('names the role in both role and from on online/offline, so every reader flips it', () => {
    const mk = (msg: string) => ({ ts: 1, org: 'o', run: 'r', type: 'status', from: 'coder', msg }) as BusEvent;
    expect(translate(mk('session starting'))).toMatchObject({ role: 'coder', from: 'coder' });
    expect(translate(mk('session ended'))).toMatchObject({ type: 'org:agent:offline', role: 'coder', from: 'coder' });
  });

  it('keeps reason and data on org:checkpoint (task DAG and evidence-gate detail)', () => {
    const ev = translate({
      ts: 1,
      org: 'o',
      run: 'r',
      type: 'status',
      from: 'coder',
      reason: 'task-done',
      msg: 'task t1 done',
      data: { taskId: 't1', evidence: { sha: 'abc' } },
    } as BusEvent);
    expect(ev).toMatchObject({ type: 'org:checkpoint', reason: 'task-done', data: { taskId: 't1', evidence: { sha: 'abc' } } });
  });

  it('keeps what the Human Input view needs on org:question: blocking, and an approval\'s requestId', () => {
    const mk = (data: Record<string, unknown>) =>
      ({ ts: 1, org: 'o', run: 'r', type: 'question', from: 'coder', data }) as BusEvent;
    expect(translate(mk({ questionId: 'q1', question: 'fyi', blocking: false }))).toMatchObject({ blocking: false });
    // pre-D4 records carry no flag and are read as blocking
    expect(translate(mk({ questionId: 'q2', question: 'which?' }))).toMatchObject({ blocking: true });
    const approval = translate(
      mk({ question: 'Approval required for Bash', action: 'Bash', requestId: 'apr-1', input: { command: 'ls' } }),
    );
    expect(approval).toMatchObject({ requestId: 'apr-1', action: 'Bash' });
    expect(approval).not.toHaveProperty('blocking');
  });

  it('emits session:start BEFORE org:start so the dashboard session record exists first', async () => {
    // src/ui/dashboard.html (_odtHandleLiveEvent) only adds a run to _odtChatSessions on session:start;
    // every later event (including org:start itself) is dropped client-side
    // if that record doesn't exist yet — order is load-bearing, not cosmetic.
    const { port, events } = await recordingDashboard();
    const root = pairedRoot('fwd3-', port);

    const bus = new OrgBus('fwd-org', 'run-1', root);
    const done = attachForwarder(bus, join(root, 'control.json'));
    bus.emit({ type: 'status', msg: 'org started (1 agents)', data: { goal: 'ship it' } });
    await done.settle();
    await waitForReceived(events, 2);
    const received = events.map(e => e.body);

    expect(received.map(r => r.type)).toEqual(['session:start', 'org:start']);
    expect(received[0]).toMatchObject({ session: 'fwd-org__run-1', org: 'fwd-org', prompt: 'ship it' });
  });

  it('companionEvents: only status "org started"/"org stopped" produce session events; everything else is empty', () => {
    const mk = (p: Partial<BusEvent>): BusEvent =>
      ({ id: '1', ts: 5, org: 'o', run: 'r', type: 'status', ...p } as BusEvent);

    expect(companionEvents(mk({ msg: 'org started (2 agents)', data: { goal: 'g' } })))
      .toEqual([{ session: 'o__r', org: 'o', ts: 5, type: 'session:start', prompt: 'g' }]);
    expect(companionEvents(mk({ msg: 'org started (2 agents)' })))
      .toMatchObject([{ type: 'session:start', prompt: 'o' }]); // falls back to org name if goal missing
    expect(companionEvents(mk({ msg: 'org stopped' })))
      .toEqual([{ session: 'o__r', org: 'o', ts: 5, type: 'session:complete', status: 'complete', domains: ['ops'] }]);
    expect(companionEvents(mk({ msg: 'session starting' }))).toEqual([]);
    expect(companionEvents(mk({ type: 'chat', msg: 'hi' }))).toEqual([]);
  });

  it('attaches the dashboard auth token from the sibling dashboard-token file', async () => {
    const fixtureAuthValue = 'fixture-value-for-forwarder-header-test';
    const { port, events: received } = await recordingDashboard(fixtureAuthValue);
    const root = pairedRoot('fwd-auth-', port, {}, fixtureAuthValue);

    const bus = new OrgBus('auth-org', 'run-1', root);
    const done = attachForwarder(bus, join(root, 'control.json'));
    bus.emit({ type: 'chat', from: 'boss', msg: 'hi' });
    await done.settle();
    await waitForReceived(received, 1);

    expect(received).toHaveLength(1);
    expect(received[0].auth).toBe(fixtureAuthValue);
  });

  // Improvement 11: a live pid is not enough — the recorded server entry must
  // still exist on disk and a recorded version must be this CLI's.
  const probe = (over: Partial<import('../../src/orgrt/dashboard-health.js').DashboardProbe> = {}) => ({
    isPidAlive: () => true,
    procInfo: () => null,
    exists: () => true,
    version: '9.9.9',
    ...over,
  });

  it('does not forward to a live dashboard whose server entry no longer exists', async () => {
    const { port, events: received } = await recordingDashboard();
    const root = pairedRoot('fwd-stale-', port, {
      pid: process.pid, server: '/deleted-worktree/dist/src/ui/server.mjs',
    });
    const bus = new OrgBus('o', 'r', root);
    const done = attachForwarder(bus, join(root, 'control.json'), probe({ exists: () => false }));
    bus.emit({ type: 'chat', from: 'boss', msg: 'hi' });
    await done.settle();
    await new Promise(r => setTimeout(r, 100));
    expect(received).toHaveLength(0);
  });

  it('does not forward to a dashboard recorded for another CLI version', async () => {
    const { port, events: received } = await recordingDashboard();
    const root = pairedRoot('fwd-ver-', port);
    const ctl = { pid: process.pid, port, url: `http://127.0.0.1:${port}`, server: '/x/ui/server.mjs' };
    writeFileSync(join(root, 'control.json'), JSON.stringify({ ...ctl, version: '1.0.0' }));
    const bus = new OrgBus('o', 'r', root);
    const done = attachForwarder(bus, join(root, 'control.json'), probe());
    bus.emit({ type: 'chat', from: 'boss', msg: 'old' });
    await done.settle();
    await new Promise(r => setTimeout(r, 100));
    expect(received).toHaveLength(0);
    // the same record at this CLI's version is accepted
    writeFileSync(join(root, 'control.json'), JSON.stringify({ ...ctl, version: '9.9.9' }));
    bus.emit({ type: 'chat', from: 'boss', msg: 'new' });
    await done.settle();
    await waitForReceived(received, 1);
    expect(received).toHaveLength(1);
  });

  it('prefers the per-port dashboard-token a secondary server writes', async () => {
    const { port, events: received } = await recordingDashboard('per-port-value');
    const root = pairedRoot('fwd-tok-', port, {}, 'primary-value');
    writeFileSync(join(root, `dashboard-token-${port}`), 'per-port-value');
    const bus = new OrgBus('o', 'r', root);
    const done = attachForwarder(bus, join(root, 'control.json'));
    bus.emit({ type: 'chat', from: 'boss', msg: 'hi' });
    await done.settle();
    await waitForReceived(received, 1);
    expect(received[0].auth).toBe('per-port-value');
  });

  it('is silent (no throw) when control server is down', async () => {
    const root = mkdtempSync(join(tmpdir(), 'fwd2-'));
    writeFileSync(join(root, 'control.json'),
      JSON.stringify({ pid: 1, port: 1, url: 'http://127.0.0.1:1' }));
    const bus = new OrgBus('o', 'r', root);
    const done = attachForwarder(bus, join(root, 'control.json'));
    bus.emit({ type: 'status', msg: 'x' });
    await expect(done.settle()).resolves.toBeUndefined();
  });
});
