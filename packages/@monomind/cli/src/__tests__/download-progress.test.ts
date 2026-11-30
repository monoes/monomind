// The embedding runtime reports progress for every received block of a file.
// Each report became a line, about 16,000 of them in a piped or CI log.

import { mkdirSync, mkdtempSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

type Progress = { status: string; file: string; progress?: number };

const runtime = vi.hoisted(() => ({ cacheDir: '' }));

vi.mock('../utils/transformers-loader.js', async (orig) => ({
  ...(await orig<typeof import('../utils/transformers-loader.js')>()),
  transformersCacheDir: () => runtime.cacheDir,
  loadTransformers: async () => ({
    env: { cacheDir: runtime.cacheDir },
    pipeline: async (
      _task: string,
      model: string,
      opts: { dtype: string; progress_callback: (p: Progress) => void },
    ) => {
      const weights = opts.dtype === 'q8' ? 'onnx/model_quantized.onnx' : 'onnx/model.onnx';
      for (const file of ['config.json', 'tokenizer.json', 'tokenizer_config.json', weights]) {
        const path = join(runtime.cacheDir, model, file);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, '{}');
        if (file === weights) truncateSync(path, 2_000_000);
        opts.progress_callback({ status: 'download', file });
        opts.progress_callback({ status: 'downloading', file });
        for (let i = 0; i <= 2000; i++)
          opts.progress_callback({ status: 'progress', file, progress: i / 20 });
        opts.progress_callback({ status: 'done', file });
      }
    },
  }),
}));

import { downloadEmbeddingModels } from '../routing/model-download.js';

describe('embedding model download progress', () => {
  it('reports a few steps per file, not one line per block', async () => {
    runtime.cacheDir = mkdtempSync(join(tmpdir(), 'mm-progress-'));
    const lines: string[] = [];

    await downloadEmbeddingModels((line) => lines.push(line));

    // 8 files: a start line, at most one line per 25% and an end line each.
    expect(lines.length).toBeLessThanOrEqual(8 * 7 + 2);
    const steps = lines.filter((l) => l.startsWith('Downloading onnx/model_quantized.onnx'));
    expect(steps.slice(0, 5)).toEqual([
      'Downloading onnx/model_quantized.onnx...',
      'Downloading onnx/model_quantized.onnx... 25%',
      'Downloading onnx/model_quantized.onnx... 50%',
      'Downloading onnx/model_quantized.onnx... 75%',
      'Downloading onnx/model_quantized.onnx... 100%',
    ]);
    expect(lines).toContain('Downloaded config.json');
  });
});
