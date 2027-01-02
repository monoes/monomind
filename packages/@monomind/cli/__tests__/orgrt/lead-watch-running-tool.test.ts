// packages/@monomind/cli/__tests__/orgrt/lead-watch-running-tool.test.ts
// Proposal 7: no 'silent' alert while a role's tool call is still running,
// keeping a hard ceiling so a hung tool is still reported.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from '../../src/__tests__/tmp-track.js';

vi.mock('../../src/shared/resource-governor.js', () => ({
  checkResources: vi.fn(() => ({
    ok: true,
    freeMemMB: 2000,
    freeMemPct: 80,
    sdkProcesses: 0,
    maxSdkProcesses: 10,
  })),
  waitForCapacity: vi.fn(async () => ({
    ok: true,
    freeMemMB: 2000,
    freeMemPct: 80,
    sdkProcesses: 0,
    maxSdkProcesses: 10,
  })),
  getResourceLimits: vi.fn(() => ({ minFreeMemBytes: 0, maxSdkProcesses: 10, spawnStaggerMs: 0 })),
  configureResourceLimits: vi.fn(),
  reapOrphanedSdkProcesses: vi.fn(() => 0),
}));

const { OrgDaemon } = await import('../../src/orgrt/daemon.js');
const { dagCreateTask } = await import('../../src/orgrt/decisions.js');
const { InFlightToolTracker } = await import('../../src/orgrt/in-flight-tools.js');
const { DEFAULT_TOOL_SILENT_S, LeadWatch, leadWatchConfig } = await import(
  '../../src/orgrt/lead-watch.js'
);
type RoleSnapshot = import('../../src/orgrt/lead-watch.js').RoleSnapshot;

const TMP = process.env.TMPDIR ?? '/var/tmp';
const CFG = { notStartedMs: 90_000, silentMs: 180_000 };

const role = (over: Partial<RoleSnapshot> = {}): RoleSnapshot => ({
  id: 'builder',
  lead: 'release-captain',
  started: true,
  lastActivity: 10_000,
  waiting: false,
  openTasks: [{ id: 'task-1', title: 'BUILD r1', since: 0 }],
  ...over,
});

describe('LeadWatch (pure): running tool suppression and hard ceiling', () => {
  it('suppresses silent alerts while a tool call is running under the default hard ceiling, then fires at the ceiling', () => {
    const w = new LeadWatch(CFG);
    const running = role({ runningToolSince: 10_000, runningToolName: 'Bash' });
    // Past normal silent_s (180s), 5m, and 10m (typical build/test): no alert
    expect(w.tick([running], 195_000)).toEqual([]);
    expect(w.tick([running], 310_000)).toEqual([]);
    expect(w.tick([running], 610_000)).toEqual([]);
    expect(w.tick([running], 10_000 + DEFAULT_TOOL_SILENT_S * 1000 - 1_000)).toEqual([]);
    // At the hard ceiling: hung tool IS reported
    const [n] = w.tick([running], 10_000 + DEFAULT_TOOL_SILENT_S * 1000 + 1_000);
    expect(n).toBeDefined();
    expect(n.kind).toBe('silent');
    expect(n.role).toBe('builder');
    expect(n.lead).toBe('release-captain');
    expect(n.text).toContain('has gone silent');
    expect(n.text).toContain('Bash');
  });

  it('supports custom tool_silent_s without changing the default leadWatchConfig shape', () => {
    expect(leadWatchConfig({})).toEqual({ notStartedMs: 90_000, silentMs: 180_000 });
    expect(leadWatchConfig({ lead_watch: { tool_silent_s: 600 } })).toEqual({
      notStartedMs: 90_000,
      silentMs: 180_000,
      toolSilentMs: 600_000,
    });
    // A tool_silent_s smaller than silent_s never fires earlier than silent_s
    const w = new LeadWatch({ notStartedMs: 90_000, silentMs: 180_000, toolSilentMs: 60_000 });
    const running = role({ runningToolSince: 10_000, runningToolName: 'Bash' });
    expect(w.tick([running], 100_000)).toEqual([]);
    expect(w.tick([running], 191_000)).toHaveLength(1);
  });

  it('reverts to normal silent_s once the tool call completes', () => {
    const w = new LeadWatch(CFG);
    // Tool runs for 400s — suppressed the entire time
    expect(w.tick([role({ runningToolSince: 10_000, runningToolName: 'Bash' })], 400_000)).toEqual(
      [],
    );
    // Tool finishes at 410s, role emits tool_result (lastActivity=410s) and goes quiet
    const idleAfterTool = role({ lastActivity: 410_000 });
    expect(w.tick([idleAfterTool], 580_000)).toEqual([]); // 170s < 180s
    const [n] = w.tick([idleAfterTool], 591_000); // 181s >= 180s
    expect(n.kind).toBe('silent');
    expect(n.text).not.toContain('still running');
  });

  it('uses oldest running tool against ceiling when another tool recently produced activity', () => {
    const w = new LeadWatch(CFG);
    // Tool A started at 10s (hung), tool B finished at 500s -> lastActivity = 500s
    const r = role({ lastActivity: 500_000, runningToolSince: 10_000, runningToolName: 'Bash' });
    expect(w.tick([r], 600_000)).toEqual([]); // only 100s since lastActivity (< silentMs)
    expect(w.tick([r], 700_000)).toEqual([]); // 200s silent, tool A at 690s (< 900s ceiling)
    const [n] = w.tick([r], 10_000 + DEFAULT_TOOL_SILENT_S * 1000 + 1_000);
    expect(n.kind).toBe('silent');
    expect(n.text).toContain('Bash');
  });
});

describe('InFlightToolTracker', () => {
  const ev = (over: Record<string, unknown>) => ({
    id: 'e1',
    ts: 1,
    org: 'alpha',
    run: 'r1',
    ...over,
  });

  it('tracks allow tool events with call_id until matching tool_result', () => {
    const tr = new InFlightToolTracker();
    tr.observe(
      ev({ type: 'tool', from: 'builder', tool: 'Bash', decision: 'allow', data: { call_id: 'c1' } }) as any,
      100,
    );
    expect(tr.oldest('builder')).toEqual({ since: 100, tool: 'Bash' });
    tr.observe(
      ev({ type: 'tool', from: 'builder', tool: 'Read', decision: 'allow', data: { call_id: 'c2' } }) as any,
      200,
    );
    expect(tr.oldest('builder')).toEqual({ since: 100, tool: 'Bash' });
    tr.observe(ev({ type: 'tool_result', from: 'builder', data: { call_id: 'c1', ok: true } }) as any, 300);
    expect(tr.oldest('builder')).toEqual({ since: 200, tool: 'Read' });
    tr.observe(ev({ type: 'tool_result', from: 'builder', data: { call_id: 'c2', ok: true } }) as any, 400);
    expect(tr.oldest('builder')).toBeUndefined();
  });

  it('ignores denied tools, uncorrelated tool events without call_id, and start-only synthetic tool_activity', () => {
    const tr = new InFlightToolTracker();
    tr.observe(
      ev({ type: 'tool', from: 'builder', tool: 'Bash', decision: 'deny', data: { call_id: 'd1' } }) as any,
      100,
    );
    tr.observe(
      ev({ type: 'tool', from: 'builder', tool: 'Bash', decision: 'allow', data: {} }) as any,
      100,
    );
    tr.observe(
      ev({
        type: 'tool_activity',
        from: 'builder',
        data: { phase: 'start', id: 'activity_1', name: 'Bash', input: null },
      }) as any,
      100,
    );
    expect(tr.oldest('builder')).toBeUndefined();
  });

  it('tracks correlated tool_activity start/end and clears on usage or session end/error/restart', () => {
    const tr = new InFlightToolTracker();
    tr.observe(
      ev({
        type: 'tool_activity',
        from: 'builder',
        data: { phase: 'start', id: 'tu_1', name: 'Bash', input: { command: 'pnpm test' } },
      }) as any,
      100,
    );
    expect(tr.oldest('builder')).toEqual({ since: 100, tool: 'Bash' });
    tr.observe(
      ev({ type: 'tool_activity', from: 'builder', data: { phase: 'end', id: 'tu_1', ok: true } }) as any,
      200,
    );
    expect(tr.oldest('builder')).toBeUndefined();

    // Turn end (usage) clears any dangling entry
    tr.observe(
      ev({ type: 'tool', from: 'builder', tool: 'Bash', decision: 'allow', data: { call_id: 'c3' } }) as any,
      300,
    );
    tr.observe(ev({ type: 'usage', from: 'builder' }) as any, 400);
    expect(tr.oldest('builder')).toBeUndefined();

    // Session error clears any dangling entry
    tr.observe(
      ev({ type: 'tool', from: 'builder', tool: 'Bash', decision: 'allow', data: { call_id: 'c4' } }) as any,
      500,
    );
    tr.observe(ev({ type: 'status', from: 'builder', reason: 'session-error' }) as any, 600);
    expect(tr.oldest('builder')).toBeUndefined();
  });
});

const pauseOnBuildQuery = ({ prompt }: any) =>
  (async function* () {
    for await (const m of prompt) {
      if (/BUILD r1/.test(String(m.message?.content ?? ''))) {
        await new Promise(() => {});
      }
      yield {
        type: 'assistant',
        message: { content: [{ type: 'text', text: `echo: ${m.message.content}` }] },
      };
      yield { type: 'result', subtype: 'success', usage: { input_tokens: 1, output_tokens: 1 } };
    }
  })();

describe('lead watch (daemon, scripted): running tool call', () => {
  const daemons: Array<InstanceType<typeof OrgDaemon>> = [];
  afterEach(async () => {
    for (const d of daemons.splice(0)) await d.stopAll();
  });

  async function boot(leadWatch: Record<string, unknown>) {
    const root = mkdtempSync(join(TMP, 'lw-tool-'));
    mkdirSync(join(root, '.monomind/orgs'), { recursive: true });
    writeFileSync(
      join(root, '.monomind/orgs/alpha.json'),
      JSON.stringify({
        name: 'alpha',
        goal: 'g',
        run_config: { idle_minutes: 0, lead_watch: leadWatch },
        roles: [
          { id: 'boss', title: 'Boss', type: 'boss', reports_to: null },
          { id: 'builder', title: 'Builder', type: 'specialist', reports_to: 'boss' },
        ],
      }),
    );
    const d = new OrgDaemon(root, { queryFn: pauseOnBuildQuery as any, forward: false });
    daemons.push(d);
    const running = await d.startOrg('alpha');
    const notices = () => running.busEvents().filter((e) => e.reason === 'lead-watch');
    const waitFor = async (pred: () => boolean, ms = 15_000) => {
      const t0 = Date.now();
      while (Date.now() - t0 < ms && !pred()) await new Promise((r) => setTimeout(r, 25));
      return pred();
    };
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    return { d, running, notices, waitFor, sleep };
  }

  it('does not alert while a tool call is running, alerts after tool finishes and role goes silent, and alerts at hard ceiling if tool hangs', async () => {
    const t = await boot({ not_started_s: 60, silent_s: 0.3, tool_silent_s: 1.5 });
    await t.d.deliver('alpha', 'boss', 'builder', 'hi', 'hello');
    expect(
      await t.waitFor(() =>
        t.running.busEvents().some((e) => e.from === 'builder' && e.type === 'usage'),
      ),
    ).toBe(true);
    dagCreateTask(t.d, 'alpha', 'boss', 'BUILD r1', 'builder', []);
    // Start a Bash tool call
    t.running.bus.emit({
      type: 'tool',
      from: 'builder',
      tool: 'Bash',
      decision: 'allow',
      data: { call_id: 'call-build-1', input: { command: 'pnpm -r run build' } },
    });
    // Wait well past silent_s (0.3s) while tool is running — no alert
    await t.sleep(750);
    expect(t.notices()).toHaveLength(0);

    // Tool finishes; role then sits silent past silent_s (0.3s) — alert fires
    t.running.bus.emit({
      type: 'tool_result',
      from: 'builder',
      tool: 'Bash',
      data: { call_id: 'call-build-1', ok: true },
    });
    expect(await t.waitFor(() => t.notices().length >= 1, 5_000)).toBe(true);
    expect(t.notices()[0].data).toMatchObject({ role: 'builder', kind: 'silent' });

    // Start a second tool that hangs past tool_silent_s (1.5s) — hard ceiling alerts
    t.running.bus.emit({
      type: 'tool',
      from: 'builder',
      tool: 'Bash',
      decision: 'allow',
      data: { call_id: 'call-hung-2', input: { command: 'sleep 9999' } },
    });
    await t.sleep(750);
    expect(t.notices()).toHaveLength(1); // still suppressed under ceiling
    expect(await t.waitFor(() => t.notices().length >= 2, 5_000)).toBe(true);
    expect(t.notices()[1].data).toMatchObject({ role: 'builder', kind: 'silent' });
  }, 30_000);
});
