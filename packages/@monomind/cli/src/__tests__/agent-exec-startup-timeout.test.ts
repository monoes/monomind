/**
 * #867: the claude start-up watchdog of `agent exec --settings` — its default,
 * the MONOMIND_AGENT_STARTUP_TIMEOUT override and the error it emits. Runs the
 * command layer and the real ClaudeAgentRunner over a fake, slow-starting SDK
 * query (fake timers; no real SDK or CLI calls).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runExec } from '../commands/agent-exec.js';
import { ClaudeAgentRunner } from '../orgrt/agent-runner.js';
import type { CommandContext } from '../types.js';

const ENV = 'MONOMIND_AGENT_STARTUP_TIMEOUT';

/** An SDK query whose `system/init` arrives only after `initAfterMs`. */
function slowStartRunner(initAfterMs: number, started: () => void): ClaudeAgentRunner {
  const query = () =>
    (async function* () {
      const init = new Promise((r) => setTimeout(r, initAfterMs));
      started();
      await init;
      yield { type: 'system', subtype: 'init', session_id: 's1', mcp_servers: [] };
      yield {
        type: 'result',
        session_id: 's1',
        subtype: 'success',
        is_error: false,
        usage: { input_tokens: 1, output_tokens: 1 },
      };
    })();
  return new ClaudeAgentRunner(query as never);
}

async function exec(flags: Record<string, unknown>, initAfterMs: number) {
  const events: Record<string, unknown>[] = [];
  const ctx: CommandContext = {
    args: [],
    flags: { _: [], runtime: 'claude', prompt: 'hi', settings: 'user', ...flags },
    cwd: process.cwd(),
    interactive: false,
  };
  let started = () => {};
  const querying = new Promise<void>((r) => {
    started = r;
  });
  const done = runExec(ctx, {
    runnerOverride: slowStartRunner(initAfterMs, started),
    emit: (ev) => events.push(ev),
    returnGraceMs: 10,
  });
  // The runner loads the SDK in real time first; a usage error never queries.
  await Promise.race([querying, done]);
  await vi.advanceTimersByTimeAsync(initAfterMs + 1_000);
  const code = await done;
  const errors = events.filter((e) => e.type === 'error');
  return { code, events, errors };
}

describe('agent exec start-up watchdog (#867)', () => {
  beforeEach(() => {
    vi.stubEnv(ENV, undefined);
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('by default lets a turn that is ready after 31s run', async () => {
    const { code, errors } = await exec({}, 31_000);
    expect(errors).toEqual([]);
    expect(code).toBe(0);
  });

  it('by default still waits just under 120s', async () => {
    const { code } = await exec({}, 119_000);
    expect(code).toBe(0);
  });

  it('past 120s ends the turn with a fatal runner-error naming how to raise the limit', async () => {
    const { code, errors, events } = await exec({}, 121_000);
    expect(code).toBe(1);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ code: 'runner-error', fatal: true });
    const message = String(errors[0].message);
    expect(message).toContain('claude did not initialize (settings/MCP startup hang?)');
    expect(message).toContain('within 120s');
    expect(message).toContain('--startup-timeout');
    expect(message).toContain(ENV);
    expect(events.at(-1)).toMatchObject({ type: 'done', exit_code: 1 });
  });

  it(`${ENV} raises the limit (same duration format as the flag)`, async () => {
    vi.stubEnv(ENV, '5m');
    const { code } = await exec({}, 200_000);
    expect(code).toBe(0);
  });

  it(`${ENV} as a plain number is seconds and may lower the limit`, async () => {
    vi.stubEnv(ENV, '10');
    const { code, errors } = await exec({}, 11_000);
    expect(code).toBe(1);
    expect(String(errors[0].message)).toContain('within 10s');
  });

  it(`--startup-timeout wins over ${ENV}`, async () => {
    vi.stubEnv(ENV, '10s');
    const { code } = await exec({ 'startup-timeout': '60s' }, 31_000);
    expect(code).toBe(0);
  });

  it('an empty variable means the default', async () => {
    vi.stubEnv(ENV, '');
    const { code } = await exec({}, 31_000);
    expect(code).toBe(0);
  });

  it.each(['soon', '0', '1000h'])('rejects %s in the variable as a usage error', async (bad) => {
    vi.stubEnv(ENV, bad);
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const { code, events } = await exec({}, 1_000);
    expect(code).toBe(2);
    expect(events).toEqual([]);
    expect(String(stderr.mock.calls.join(''))).toContain(`invalid ${ENV} duration: "${bad}"`);
  });

  it('ignores a bad variable on a turn the watchdog does not cover', async () => {
    vi.stubEnv(ENV, 'soon');
    const { code } = await exec({ settings: 'none' }, 1_000);
    expect(code).toBe(0);
  });
});
