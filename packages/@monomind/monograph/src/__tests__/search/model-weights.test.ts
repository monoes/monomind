// #894: a model directory is not a model. An interrupted or refused download
// leaves a directory holding only config.json, which must read as absent.
import { mkdirSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { missingModelFiles } from '../../embeddings/model-weights.js';

const MODEL = 'org/model';

describe('missingModelFiles', () => {
  let cacheDir: string;
  beforeEach(() => {
    cacheDir = mkdtempSync(join(tmpdir(), 'model-weights-'));
  });
  afterEach(() => rmSync(cacheDir, { recursive: true, force: true }));

  function file(rel: string, bytes = 10): void {
    const path = join(cacheDir, MODEL, rel);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, '');
    truncateSync(path, bytes); // sparse: large "weights" without writing them
  }
  const tokenizer = () => {
    file('config.json');
    file('tokenizer.json');
    file('tokenizer_config.json');
  };

  it('reports every file for a missing or unknown cache directory', () => {
    const all = ['config.json', 'tokenizer.json', 'tokenizer_config.json', 'onnx/model.onnx'];
    expect(missingModelFiles(cacheDir, MODEL, 'fp32')).toEqual(all);
    expect(missingModelFiles(undefined, MODEL, 'fp32')).toEqual(all);
    expect(missingModelFiles(null, MODEL, 'fp32')).toEqual(all);
  });

  it('reports a config-only cache as missing its weights and tokenizer', () => {
    file('config.json');
    expect(missingModelFiles(cacheDir, MODEL, 'q8')).toEqual([
      'tokenizer.json',
      'tokenizer_config.json',
      'onnx/model_quantized.onnx',
    ]);
  });

  it('is empty only when the file the dtype opens is there', () => {
    tokenizer();
    file('onnx/model_quantized.onnx', 2_000_000);
    expect(missingModelFiles(cacheDir, MODEL, 'q8')).toEqual([]);
    // fp32 loads a different file: q8 weights do not satisfy it.
    expect(missingModelFiles(cacheDir, MODEL, 'fp32')).toEqual(['onnx/model.onnx']);
  });

  it('rejects a weights file too small to be a model', () => {
    tokenizer();
    file('onnx/model.onnx', 130); // an error page or a git-lfs pointer
    expect(missingModelFiles(cacheDir, MODEL, 'fp32')).toEqual(['onnx/model.onnx']);
  });
});
