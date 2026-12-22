import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { meshCall } from '../../packages/@monomind/cli/src/mesh/client.js';
import { MeshHub } from '../../packages/@monomind/cli/src/mesh/hub.js';
import {
  DEFAULT_MAX_CONSECUTIVE_WAKES,
  DEFAULT_MAX_THREAD_HOPS,
  evaluateStopWakeup,
  isStopWakeupDisabled,
  resetConsecutiveWakes,
} from '../../packages/@monomind/cli/src/mesh/stop-wakeup.js';

const HOOK = join(__dirname, '../../.claude/helpers/mesh-inbox.cjs');
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const hello = (sessionId: string, alias: string) => ({
  op: 'hello',
  id: `h-${sessionId}`,
  tier: 'session',
  runtime: 'claude-code',
  pid: 4242,
  project: 'p1',
  projectPath: '/w/p1',
  sessionId,
  alias,
});

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'mesh-stop-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const hub = await MeshHub.start({ dir, host: 'h', isAlive: () => true });
  cleanups.push(() => hub.stop());
  const a = await meshCall(hello('sa', 'alpha'), { dir });
  const b = await meshCall(hello('sb', 'beta'), { dir });
  mkdirSync(join(dir, 'sessions'), { recursive: true, mode: 0o700 });
  const sessionFile = join(dir, 'sessions', `${process.pid}.json`);
  writeFileSync(sessionFile, JSON.stringify({ addr: b.addr, key: b.key, alias: 'beta' }));
  return { dir, a, b, sessionFile };
}

const runHook = (dir: string, args: string[] = [], env: Record<string, string | undefined> = {}) =>
  new Promise<{ stdout: string; code: number | null }>((resolve) => {
    const mergedEnv: NodeJS.ProcessEnv = { ...process.env, MONOMIND_MESH_DIR: dir };
    // Clear CI/unattended vars from the test runner env unless explicitly set by the test
    delete mergedEnv.CI;
    delete mergedEnv.MONOMIND_HEADLESS;
    delete mergedEnv.MONOMIND_ORG_ROLE;
    delete mergedEnv.MONOMIND_ORG_NAME;
    delete mergedEnv.MONOMIND_SDK_AGENT;
    delete mergedEnv.MONOMIND_AGENT_EXEC;
    delete mergedEnv.CLAUDE_CODE_ENTRYPOINT;
    for (const [k, v] of Object.entries(env)) {
      if (v === undefined) delete mergedEnv[k];
      else mergedEnv[k] = v;
    }
    const child = execFile(process.execPath, [HOOK, ...args], { env: mergedEnv }, (_err, stdout) =>
      resolve({ stdout, code: child.exitCode }),
    );
  });

describe('isStopWakeupDisabled', () => {
  it('disables under CI, headless, unattended org/SDK runs, or explicit opt-out', () => {
    expect(isStopWakeupDisabled({})).toBe(false);
    expect(isStopWakeupDisabled({ CI: 'false' })).toBe(false);
    expect(isStopWakeupDisabled({ CI: '0' })).toBe(false);
    expect(isStopWakeupDisabled({ CI: 'true' })).toBe(true);
    expect(isStopWakeupDisabled({ CI: '1' })).toBe(true);
    expect(isStopWakeupDisabled({ MONOMIND_HEADLESS: '1' })).toBe(true);
    expect(isStopWakeupDisabled({ MONOMIND_ORG_ROLE: 'lead' })).toBe(true);
    expect(isStopWakeupDisabled({ MONOMIND_SDK_AGENT: '1' })).toBe(true);
    expect(isStopWakeupDisabled({ CLAUDE_CODE_ENTRYPOINT: 'sdk-ts' })).toBe(true);
    expect(isStopWakeupDisabled({ MONOMIND_MESH_STOP_WAKEUP: '0' })).toBe(true);
    expect(isStopWakeupDisabled({ MONOMIND_MESH_STOP_WAKEUP: 'off' })).toBe(true);
  });
});

describe('evaluateStopWakeup', () => {
  it('wakes only on ask messages, leaving say/reply unread, and respects consecutive wake cap + reset', async () => {
    const { dir, a, b, sessionFile } = await setup();
    const stateFile = sessionFile.replace(/\.json$/, '.wakeup.json');
    const call = (req: Record<string, unknown>) => meshCall(req, { dir });

    // Send a say message — should NOT wake
    await call({
      op: 'send',
      id: 's0',
      addr: a.addr,
      key: a.key,
      to: 'beta',
      kind: 'say',
      body: 'just fyi',
    });
    const noWake = await evaluateStopWakeup({
      auth: { addr: String(b.addr), key: String(b.key) },
      stateFile,
      call,
      env: {},
    });
    expect(noWake).toBeNull();

    // Send 4 ask messages across consecutive wakeups; cap is DEFAULT_MAX_CONSECUTIVE_WAKES (3)
    expect(DEFAULT_MAX_CONSECUTIVE_WAKES).toBe(3);
    for (let i = 1; i <= 4; i++) {
      await call({
        op: 'send',
        id: `ask-${i}`,
        addr: a.addr,
        key: a.key,
        to: 'beta',
        kind: 'ask',
        body: `question ${i}`,
      });
      const res = await evaluateStopWakeup({
        auth: { addr: String(b.addr), key: String(b.key) },
        stateFile,
        call,
        env: {},
      });
      if (i <= 3) {
        expect(res).not.toBeNull();
        expect(res?.decision).toBe('block');
        expect(res?.reason).toContain(`question ${i}`);
      } else {
        // 4th consecutive wakeup is suppressed by the cap
        expect(res).toBeNull();
      }
    }

    // Resetting on a normal user prompt re-enables wakeups
    resetConsecutiveWakes(stateFile);
    const afterReset = await evaluateStopWakeup({
      auth: { addr: String(b.addr), key: String(b.key) },
      stateFile,
      call,
      env: {},
    });
    expect(afterReset?.decision).toBe('block');
    expect(afterReset?.reason).toContain('question 4');

    // The original `say` message was never consumed by ask-only stop wakeups!
    const rest = await call({ op: 'inbox', id: 'rest', addr: b.addr, key: b.key });
    expect((rest.messages as Array<{ body: string }>).map((m) => m.body)).toEqual(['just fyi']);
  });

  it('enforces per-thread hop limit to prevent ping-pong loops', async () => {
    const { dir, a, b, sessionFile } = await setup();
    const stateFile = sessionFile.replace(/\.json$/, '.wakeup.json');
    const call = (req: Record<string, unknown>) => meshCall(req, { dir });

    expect(DEFAULT_MAX_THREAD_HOPS).toBe(4);
    // Build a replyTo chain of depth 4 (hops 0, 1, 2, 3, 4)
    const m0 = await call({
      op: 'send',
      id: 'h0',
      addr: a.addr,
      key: a.key,
      to: 'beta',
      kind: 'say',
      body: 'hop 0',
    });
    const m1 = await call({
      op: 'send',
      id: 'h1',
      addr: b.addr,
      key: b.key,
      to: 'alpha',
      kind: 'say',
      body: 'hop 1',
      replyTo: m0.seq,
    });
    const m2 = await call({
      op: 'send',
      id: 'h2',
      addr: a.addr,
      key: a.key,
      to: 'beta',
      kind: 'say',
      body: 'hop 2',
      replyTo: m1.seq,
    });
    const m3 = await call({
      op: 'send',
      id: 'h3',
      addr: b.addr,
      key: b.key,
      to: 'alpha',
      kind: 'say',
      body: 'hop 3',
      replyTo: m2.seq,
    });
    // hop 4 — at/beyond DEFAULT_MAX_THREAD_HOPS (4) -> must NOT wake!
    await call({
      op: 'send',
      id: 'h4',
      addr: a.addr,
      key: a.key,
      to: 'beta',
      kind: 'ask',
      body: 'hop 4 ping-pong',
      replyTo: m3.seq,
    });

    const blocked = await evaluateStopWakeup({
      auth: { addr: String(b.addr), key: String(b.key) },
      stateFile,
      call,
      env: {},
    });
    expect(blocked).toBeNull();
  });
});

describe('mesh-inbox.cjs --on-stop', () => {
  it('outputs Claude Stop block decision for ask messages, skips say, and disables under CI/headless', async () => {
    const { dir, a } = await setup();

    // say-only -> silent
    await meshCall(
      { op: 'send', id: 's1', addr: a.addr, key: a.key, to: 'beta', kind: 'say', body: 'fyi' },
      { dir },
    );
    expect((await runHook(dir, ['--on-stop'])).stdout).toBe('');

    // ask under CI -> silent (and still unread!)
    await meshCall(
      {
        op: 'send',
        id: 's2',
        addr: a.addr,
        key: a.key,
        to: 'beta',
        kind: 'ask',
        body: 'need review',
      },
      { dir },
    );
    expect((await runHook(dir, ['--on-stop'], { CI: 'true' })).stdout).toBe('');
    expect((await runHook(dir, ['--on-stop'], { MONOMIND_HEADLESS: '1' })).stdout).toBe('');

    // ask in interactive session -> outputs block decision JSON
    const wake = await runHook(dir, ['--on-stop']);
    expect(wake.code).toBe(0);
    const parsed = JSON.parse(wake.stdout) as { decision: string; reason: string };
    expect(parsed.decision).toBe('block');
    expect(parsed.reason).toContain('need review');
    expect(parsed.reason).toContain('from="alpha" kind="ask"');

    // Second call with no new asks -> silent
    expect((await runHook(dir, ['--on-stop'])).stdout).toBe('');

    // Original `say` message still delivered on next normal UserPromptSubmit!
    const normal = await runHook(dir);
    expect(normal.stdout).toContain('fyi');
  });
});
