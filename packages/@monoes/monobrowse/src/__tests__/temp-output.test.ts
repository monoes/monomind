import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { CdpClient } from '../browser/cdp.js';
import { capturePdf } from '../browser/pdf.js';
import { writeOutputFile } from '../browser/temp-output.js';

const pdfClient = {
  send: async () => ({ data: Buffer.from('%PDF-marker').toString('base64') }),
} as unknown as CdpClient;

async function expectPrivate(path: string): Promise<void> {
  expect((await stat(path)).mode & 0o077).toBe(0);
  expect((await stat(dirname(path))).mode & 0o777).toBe(0o700);
}

describe('default artefact paths', () => {
  it('capturePdf with no path writes an owner-only file in a 0700 dir', async () => {
    const path = await capturePdf(pdfClient, 's1');
    await expectPrivate(path);
    expect(basename(path)).not.toMatch(/^monomind-pdf-\d+\.pdf$/);
    expect(await readFile(path, 'utf8')).toBe('%PDF-marker');
  });

  it('two default writes in the same tick get different names', async () => {
    const [a, b] = await Promise.all([
      writeOutputFile(undefined, 'monomind-x', '.txt', 'a'),
      writeOutputFile(undefined, 'monomind-x', '.txt', 'b'),
    ]);
    expect(a).not.toBe(b);
    expect(dirname(a)).toBe(dirname(b));
    await expectPrivate(a);
  });

  it('a caller-supplied path is written as given', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mb-out-sec-'));
    try {
      const target = join(dir, 'out.pdf');
      expect(await capturePdf(pdfClient, 's1', { path: target })).toBe(target);
      expect(await readFile(target, 'utf8')).toBe('%PDF-marker');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
