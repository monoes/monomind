/**
 * `agent exec` flag errors exit 2 (usage) without starting the engine:
 * an unreadable --tools-file or --prompt-file, and a --budget-usd that is not
 * a finite number above zero (NaN made the spend cap silently off).
 */

import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runExec } from '../commands/agent-exec.js';
import type { AgentRunner } from '../orgrt/agent-runner.js';
import type { CommandContext } from '../types.js';

const missing = join(process.cwd(), 'does-not-exist-r1.json');

function exec(flags: Record<string, unknown>) {
  const run = vi.fn();
  const runner: AgentRunner = {
    async *run() {
      run();
      yield { type: 'result', subtype: 'success' };
    },
  };
  const ctx: CommandContext = {
    args: [],
    flags: { _: [], runtime: 'claude', ...flags },
    cwd: process.cwd(),
    interactive: false,
  };
  return { run, code: runExec(ctx, { runnerOverride: runner, emit: () => {} }) };
}

let stderr: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
});
afterEach(() => stderr.mockRestore());

describe('agent exec flag errors', () => {
  it('a missing --tools-file is a usage error naming the path', async () => {
    const { run, code } = exec({ prompt: 'hi', tools: 'stdio', 'tools-file': missing });
    expect(await code).toBe(2);
    expect(run).not.toHaveBeenCalled();
    expect(String(stderr.mock.calls.flat().join(''))).toContain('--tools-file');
  });

  it('a missing --prompt-file is a usage error naming the path', async () => {
    const { run, code } = exec({ 'prompt-file': missing });
    expect(await code).toBe(2);
    expect(run).not.toHaveBeenCalled();
    expect(String(stderr.mock.calls.flat().join(''))).toContain(missing);
  });

  it.each(['abc', '-1', '0'])('--budget-usd %s is a usage error', async (v) => {
    const { run, code } = exec({ prompt: 'hi', 'budget-usd': v });
    expect(await code).toBe(2);
    expect(run).not.toHaveBeenCalled();
  });

  it('a positive --budget-usd still runs', async () => {
    const { run, code } = exec({ prompt: 'hi', 'budget-usd': '0.5' });
    expect(await code).toBe(0);
    expect(run).toHaveBeenCalled();
  });
});
