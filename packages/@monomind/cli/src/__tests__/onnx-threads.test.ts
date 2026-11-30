/**
 * ONNX Runtime started a thread per core: on a loaded 24-core machine 30
 * chunks cost 132 CPU-seconds, against 17.6 with four threads. The local
 * models are capped, with `MONOMIND_ONNX_THREADS` to override.
 */

import { availableParallelism } from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';

const sessions = vi.hoisted(() => [] as unknown[]);

vi.mock('../utils/transformers-loader.js', async (orig) => ({
  ...(await orig<typeof import('../utils/transformers-loader.js')>()),
  loadTransformers: async () => ({
    env: {},
    pipeline: async (_task: string, _model: string, options: { session_options?: unknown }) => {
      sessions.push(options.session_options);
      return async () => ({ data: new Float32Array([1]) });
    },
  }),
}));

import { loadLocalEmbedder } from '../memory/local-embedder.js';
import { onnxThreadOptions } from '../utils/onnx-threads.js';

const capped = Math.min(4, availableParallelism());

afterEach(() => {
  sessions.length = 0;
  delete process.env.MONOMIND_ONNX_THREADS;
});

describe('ONNX thread cap', () => {
  it('loads the memory embedder with at most four threads', async () => {
    await loadLocalEmbedder();
    expect(sessions).toEqual([{ intraOpNumThreads: capped }]);
  });

  it('takes the number from MONOMIND_ONNX_THREADS', async () => {
    process.env.MONOMIND_ONNX_THREADS = '9';
    await loadLocalEmbedder();
    expect(sessions).toEqual([{ intraOpNumThreads: 9 }]);
  });

  it('leaves the choice to ONNX Runtime at 0', () => {
    expect(onnxThreadOptions({ MONOMIND_ONNX_THREADS: '0' })).toEqual({});
  });

  it.each(['', '  ', '-2', '2.5', 'all'])('keeps the cap for %j', (value) => {
    expect(onnxThreadOptions({ MONOMIND_ONNX_THREADS: value })).toEqual({
      session_options: { intraOpNumThreads: capped },
    });
  });
});
