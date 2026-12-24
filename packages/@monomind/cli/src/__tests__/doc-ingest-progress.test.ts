import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import { createIngestProgress } from '../commands/doc-ingest-progress.js';

const dir = mkdtempSync(join(tmpdir(), 'mm-progress-'));
const files = Array.from({ length: 10 }, (_, i) => {
  const file = join(dir, `${i}.md`);
  writeFileSync(file, 'x'.repeat(100));
  return file;
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** Ingest `count` files of two chunks, one chunk every `seconds`. */
function run(tty: boolean, count: number, seconds: number) {
  let now = 0;
  const written: string[] = [];
  const progress = createIngestProgress({ tty, write: (s) => written.push(s), now: () => now });
  progress.onFiles(files);
  for (let i = 0; i < count; i++) {
    progress.onProgress(files[i], i, files.length);
    for (let c = 0; c < 2; c++) {
      now += seconds * 1000;
      progress.onChunk();
    }
  }
  return { written, progress };
}

describe('doc ingest progress', () => {
  it('writes a line about every 30 s when stderr is not a terminal', () => {
    const { written } = run(false, 10, 5);

    // 100 s of work.
    expect(written).toHaveLength(3);
    for (const line of written) expect(line).toMatch(/^[^\r]*\n$/);
    expect(written[2]).toContain('8/10 files, 18 chunks, 0.20 chunks/s');
    // 8 files took 80 s; the 2 left are the same size.
    expect(written[2]).toContain('about 20s left');
  });

  it('rewrites one line on a terminal and clears it at the end', () => {
    const { written, progress } = run(true, 2, 5);
    progress.done();

    expect(written.length).toBeGreaterThan(2);
    for (const s of written) expect(s.startsWith('\r')).toBe(true);
    expect(written.join('')).not.toContain('\n');
    expect(written.at(-1)).toMatch(/^\r +\r$/);
  });

  it('gives no estimate before there is something to estimate from', () => {
    const { written } = run(true, 1, 1);
    expect(written.join('')).not.toContain('left');
  });
});
