/**
 * A finished turn gives the caller's stdin back: no listeners left, not left
 * flowing when the turn started the flow, and still readable by the next one.
 */
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { StdioToolBridge } from '../orgrt/agent-exec-bridge.js';

const FRAME = `${JSON.stringify({ v: 1, type: 'cancel' })}\n`;
const listeners = (s: PassThrough) =>
  ['data', 'end', 'error'].map((e) => s.listenerCount(e));

function bridge(stdin: PassThrough) {
  const onCancel = vi.fn();
  const b = new StdioToolBridge(stdin, 1000, () => {}, onCancel);
  b.start();
  return { b, onCancel };
}

describe('StdioToolBridge.stop', () => {
  it('removes its listeners and pauses a stream it set flowing', async () => {
    const stdin = new PassThrough();
    const before = listeners(stdin);
    bridge(stdin).b.stop();
    expect(listeners(stdin)).toEqual(before);
    expect(stdin.isPaused()).toBe(true);
    stdin.write('kept');
    await new Promise((r) => setImmediate(r));
    expect(String(stdin.read())).toBe('kept');
  });

  it('lets the next turn hear the same stream', async () => {
    const stdin = new PassThrough();
    bridge(stdin).b.stop();
    const next = bridge(stdin);
    stdin.write(FRAME);
    await new Promise((r) => setImmediate(r));
    expect(next.onCancel).toHaveBeenCalledOnce();
    next.b.stop();
  });

  it('leaves a stream the caller already had flowing', () => {
    const stdin = new PassThrough();
    stdin.on('data', () => {});
    bridge(stdin).b.stop();
    expect(stdin.readableFlowing).toBe(true);
  });
});
