import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const spawnMock = vi.fn();
vi.mock('node:child_process', () => ({
  execSync: vi.fn(() => 'claude 1.0.0'),
  spawn: (...args: unknown[]) => spawnMock(...args),
}));

import { createClaudeLLMCaller } from '../src/routing/llm-caller.js';

const FAKE_KEY = ['not', 'a', 'real', 'credential'].join('-');
const CREDENTIAL_VARS = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'];

function fakeChild() {
  const child = new EventEmitter() as EventEmitter & {
    stdout: EventEmitter;
    stderr: EventEmitter;
    kill: () => void;
  };
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = () => {};
  setImmediate(() => {
    child.stdout.emit('data', Buffer.from('coder\n'));
    child.emit('close', 0);
  });
  return child;
}

describe('createClaudeLLMCaller child env', () => {
  const saved = { ...process.env };

  beforeEach(() => {
    spawnMock.mockReset();
    spawnMock.mockImplementation(() => fakeChild());
    for (const name of CREDENTIAL_VARS) process.env[name] = FAKE_KEY;
  });

  afterEach(() => {
    process.env = { ...saved };
  });

  it('does not pass ANTHROPIC_API_KEY or ANTHROPIC_AUTH_TOKEN to `claude --print`', async () => {
    const caller = createClaudeLLMCaller();
    expect(caller).not.toBeNull();
    await expect(caller!('classify this')).resolves.toBe('coder');

    expect(spawnMock).toHaveBeenCalledTimes(1);
    const [cmd, args, opts] = spawnMock.mock.calls[0] as [string, string[], { env: NodeJS.ProcessEnv }];
    expect(cmd).toBe('claude');
    expect(args).toContain('--print');
    expect(opts.env).not.toHaveProperty('ANTHROPIC_API_KEY');
    expect(opts.env).not.toHaveProperty('ANTHROPIC_AUTH_TOKEN');
    // The parent's own environment is left untouched.
    expect(process.env.ANTHROPIC_API_KEY).toBe(FAKE_KEY);
  });
});
