import { afterEach, describe, expect, it, vi } from 'vitest';

const seen: Array<string | undefined> = [];
vi.mock('../knowledge/document-pipeline.js', () => ({
  ingestDocument: async (filePath: string) => {
    seen.push(process.env.MONOMIND_ONNX_THREADS);
    return { filePath, chunksIndexed: 1, scope: 'shared', skipped: false };
  },
  ingestDirectory: vi.fn(),
  forgetStaleAutomatic: vi.fn(),
}));

import { ingestCommand } from '../commands/doc-ingest.js';

const saved = process.env.MONOMIND_ONNX_THREADS;
afterEach(() => {
  if (saved === undefined) delete process.env.MONOMIND_ONNX_THREADS;
  else process.env.MONOMIND_ONNX_THREADS = saved;
  seen.length = 0;
});

const ingest = (threads: unknown) =>
  ingestCommand.action!({
    args: ['package.json'],
    flags: { _: [], threads },
    cwd: process.cwd(),
    interactive: false,
  } as never);

describe('doc ingest --threads', () => {
  it('sets MONOMIND_ONNX_THREADS for the run', async () => {
    await ingest(2);
    expect(seen).toEqual(['2']);
  });

  it('refuses a value that is not a whole number', async () => {
    const result = await ingest('many');
    expect(result).toMatchObject({ success: false, exitCode: 1 });
    expect(seen).toEqual([]);
  });
});
