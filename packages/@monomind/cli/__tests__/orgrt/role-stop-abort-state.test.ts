/**
 * Planned stop vs real crash classification in role-incarnation.ts.
 *
 * Runners format abort exits differently (e.g. agy exits 1 with "context canceled").
 * Classification must follow abort state, not message text: a stop-aborted role
 * ends cleanly without a crash entry, while a genuine crash (including one with
 * the exact same message text before stop, or already backing off when stop lands)
 * is still recorded as crashed.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { AgentMessage, AgentRunArgs, AgentRunner } from '../../src/orgrt/agent-runner.js';
import { OrgDaemon } from '../../src/orgrt/daemon.js';
import { summarizeRun } from '../../src/orgrt/reporting.js';

function makeOrgDir(name: string): string {
  const root = mkdtempSync(join(tmpdir(), `role-stop-state-${name}-`));
  mkdirSync(join(root, '.monomind', 'orgs'), { recursive: true });
  writeFileSync(
    join(root, '.monomind', 'orgs', `${name}.json`),
    JSON.stringify({
      name,
      goal: 'test stop classification',
      roles: [{ id: 'boss', title: 'Boss', type: 'boss', reports_to: null }],
    }),
  );
  return root;
}

describe('role-incarnation stop classification from abort state', () => {
  it('records a stop-aborted agy-style run ("context canceled", exit 1) as ended, not crashed', async () => {
    const root = makeOrgDir('agy-complete');
    let ready = false;
    const runner: AgentRunner = {
      async *run(args: AgentRunArgs): AsyncIterable<AgentMessage> {
        const it = args.prompt[Symbol.asyncIterator]();
        const aborted = new Promise<never>((_, reject) => {
          const fail = () =>
            reject(new Error('AntigravityAgentRunner: agy failed (exit 1): context canceled'));
          if (args.signal?.aborted) fail();
          else args.signal?.addEventListener('abort', fail, { once: true });
        });
        aborted.catch(() => {});
        while (true) {
          ready = true;
          const r = await Promise.race([it.next(), aborted]);
          if (r.done) await aborted;
          yield { type: 'assistant', session_id: 'c1', text: 'done' };
          yield { type: 'result', session_id: 'c1', subtype: 'success', input_tokens: 1, output_tokens: 1 };
        }
      },
    };

    const daemon = new OrgDaemon(root, {
      runner,
      forward: false,
      stopWaitMs: 1_000,
      crashBackoffsMs: [],
    });
    const running = await daemon.startOrg('agy-complete');
    await vi.waitFor(() => expect(ready).toBe(true));
    await daemon.stopOrg('agy-complete', { closedBy: 'org-complete' });

    const events = running.busEvents();
    expect(running.agents.get('boss')?.status).toBe('ended');
    expect(
      events.some((e) => e.type === 'audit' && e.reason === 'agent-session-crash' && e.from === 'boss'),
    ).toBe(false);
    expect(
      events.some((e) => e.type === 'status' && e.reason === 'session-error' && e.from === 'boss'),
    ).toBe(false);
    const stopped = events.find(
      (e) => e.type === 'status' && e.reason === 'agent-stopped' && e.from === 'boss',
    );
    expect(stopped).toBeDefined();
    expect(stopped?.msg).toMatch(/stopped with the org \(org_complete\)/);
    expect((stopped?.data as { error?: string })?.error).toContain('context canceled');
    expect(summarizeRun(events).crashes).toEqual([]);
  }, 10_000);

  it('still records a genuine crash even if its error text says "context canceled"', async () => {
    const root = makeOrgDir('real-crash');
    const runner: AgentRunner = {
      async *run(): AsyncIterable<AgentMessage> {
        throw new Error('AntigravityAgentRunner: agy failed (exit 1): context canceled');
      },
    };

    const daemon = new OrgDaemon(root, {
      runner,
      forward: false,
      stopWaitMs: 1_000,
      crashBackoffsMs: [],
    });
    const running = await daemon.startOrg('real-crash');
    await vi.waitFor(() => expect(running.agents.get('boss')?.status).toBe('crashed'));
    await daemon.stopOrg('real-crash');

    const events = running.busEvents();
    const crash = events.find(
      (e) => e.type === 'audit' && e.reason === 'agent-session-crash' && e.from === 'boss',
    );
    expect(crash).toBeDefined();
    expect(crash?.msg).toContain('context canceled');
    expect(summarizeRun(events).crashes).toEqual(['boss']);
  }, 10_000);

  it('still records a crash that was already backing off when stopOrg landed', async () => {
    const root = makeOrgDir('backoff-crash');
    let crashedOnce = false;
    const runner: AgentRunner = {
      async *run(): AsyncIterable<AgentMessage> {
        crashedOnce = true;
        throw new Error('ECONNRESET: socket hang up');
      },
    };

    const daemon = new OrgDaemon(root, {
      runner,
      forward: false,
      stopWaitMs: 1_000,
      crashBackoffsMs: [5_000],
    });
    const running = await daemon.startOrg('backoff-crash');
    await vi.waitFor(() => expect(crashedOnce).toBe(true));
    await vi.waitFor(() =>
      expect(running.busEvents().some((e) => e.reason === 'agent-restart')).toBe(true),
    );
    await daemon.stopOrg('backoff-crash');

    const events = running.busEvents();
    expect(running.agents.get('boss')?.status).toBe('crashed');
    const crash = events.find(
      (e) => e.type === 'audit' && e.reason === 'agent-session-crash' && e.from === 'boss',
    );
    expect(crash?.msg).toContain('ECONNRESET: socket hang up');
    expect(
      events.some((e) => e.type === 'status' && e.reason === 'agent-stopped' && e.from === 'boss'),
    ).toBe(false);
    expect(summarizeRun(events).crashes).toEqual(['boss']);
  }, 10_000);

  it('still records a crash when stopOrg lands during session-run cleanup after the error occurred', async () => {
    const root = makeOrgDir('crash-before-stop');
    let failNow!: () => void;
    const failed = new Promise<never>((_, reject) => {
      failNow = () => reject(new Error('ECONNRESET: connection dropped'));
    });
    failed.catch(() => {});
    let ready = false;
    const runner: AgentRunner = {
      async *run(args: AgentRunArgs): AsyncIterable<AgentMessage> {
        const it = args.prompt[Symbol.asyncIterator]();
        const aborted = new Promise<never>((_, reject) => {
          const onAbort = () =>
            reject(new Error('AntigravityAgentRunner: agy failed (exit 1): context canceled'));
          if (args.signal?.aborted) onAbort();
          else args.signal?.addEventListener('abort', onAbort, { once: true });
        });
        aborted.catch(() => {});
        while (true) {
          ready = true;
          const r = await Promise.race([it.next(), failed, aborted]);
          if (r.done) await aborted;
          yield { type: 'assistant', session_id: 'c1', text: 'ok' };
          yield { type: 'result', session_id: 'c1', subtype: 'success', input_tokens: 1, output_tokens: 1 };
        }
      },
    };

    const daemon = new OrgDaemon(root, {
      runner,
      forward: false,
      stopWaitMs: 1_000,
      crashBackoffsMs: [],
    });
    const running = await daemon.startOrg('crash-before-stop');
    await vi.waitFor(() => expect(ready).toBe(true));

    // Trigger stopOrg right as session-run emits session-error, before
    // role-incarnation's catch runs: abort.signal.aborted flips to true during
    // cleanup, even though the error happened before any stop was requested.
    let stopPromise: Promise<void> | undefined;
    running.bus.subscribe((e) => {
      if (e.reason === 'session-error' && !stopPromise) {
        stopPromise = daemon.stopOrg('crash-before-stop');
      }
    });

    failNow();
    await vi.waitFor(() => expect(stopPromise).toBeDefined());
    await stopPromise;

    const events = running.busEvents();
    expect(running.agents.get('boss')?.status).toBe('crashed');
    const crash = events.find(
      (e) => e.type === 'audit' && e.reason === 'agent-session-crash' && e.from === 'boss',
    );
    expect(crash).toBeDefined();
    expect(crash?.msg).toContain('ECONNRESET: connection dropped');
    expect(
      events.some((e) => e.type === 'status' && e.reason === 'agent-stopped' && e.from === 'boss'),
    ).toBe(false);
    expect(summarizeRun(events).crashes).toEqual(['boss']);
  }, 10_000);
});
