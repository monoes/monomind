/**
 * connectToTarget() opens a CDP socket before attaching and enabling the
 * session domains. The caller only keeps the client on success, so a failure
 * after connect must close the client itself, or the open socket holds the
 * process alive until the force-exit watchdog.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

const close = vi.fn();
const send = vi.fn(async (method: string) => {
  if (method === 'Target.attachToTarget') return { sessionId: 'sess-1' };
  if (method === 'DOM.enable') throw new Error('DOM.enable failed');
  return {};
});

vi.mock('../browser/cdp.js', () => ({
  CdpClient: class {
    connect = vi.fn(async () => {});
    send = send;
    close = close;
    on = vi.fn();
  },
  fetchTargets: vi.fn(async () => [
    { id: 't1', type: 'page', webSocketDebuggerUrl: 'ws://127.0.0.1:1/devtools/page/t1' },
  ]),
  fetchNewTarget: vi.fn(),
}));

const { connectToTarget } = await import('../browser/browser-page.js');

afterEach(() => {
  vi.clearAllMocks();
});

describe('connectToTarget cleanup', () => {
  it('closes the client and rethrows when enabling session domains fails', async () => {
    await expect(connectToTarget(9222)).rejects.toThrow('DOM.enable failed');
    expect(close).toHaveBeenCalledTimes(1);
  });
});
