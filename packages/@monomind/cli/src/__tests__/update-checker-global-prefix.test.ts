/**
 * The update check resolves `npm prefix -g` at most once per process instead
 * of once per not-locally-installed package (each call has a 3 s timeout on
 * the CLI start-up path).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

const execFileSync = vi.hoisted(() => vi.fn(() => '/nonexistent-global-prefix-i2\n'));
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  execFileSync,
}));

import { checkForUpdates } from '../update/checker.js';

const prefixCalls = () =>
  execFileSync.mock.calls.filter((call) => (call as unknown[]).flat(2).includes('prefix')).length;

describe('checkForUpdates global npm prefix', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('calls npm prefix -g at most once per check', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: false })),
    );
    await checkForUpdates(undefined, { slotReserved: true });
    await checkForUpdates(undefined, { slotReserved: true });
    expect(prefixCalls()).toBeLessThanOrEqual(1);
  });
});
