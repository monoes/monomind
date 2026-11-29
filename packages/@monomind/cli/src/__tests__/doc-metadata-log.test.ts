/**
 * #896: reading the document metadata log never changes it; only a write
 * compacts it, under a lock, and only once most of its lines are dead. Several
 * processes appending while compaction runs lose nothing.
 */

import { spawn } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  appendMetadata,
  findDocumentRecord,
  listDocuments,
  listDocumentVersions,
  liveContentHashes,
  readMetadataLog,
  removeDocument,
} from '../knowledge/document-index.js';

const require = createRequire(import.meta.url);
const TSX = require.resolve('tsx');
const INDEX_MODULE = fileURLToPath(new URL('../knowledge/document-index.ts', import.meta.url));
const PADDING = 'x'.repeat(2000);

let root = '';
const logFile = () => join(root, '.monomind', 'knowledge', 'doc-metadata.jsonl');
const record = (name: string, version: number, extra: Record<string, unknown> = {}) => ({
  filePath: join(root, name),
  contentHash: `${name}-v${version}`,
  chunkCount: 1,
  indexedAt: new Date(version * 1000).toISOString(),
  scope: 'shared',
  size: 1,
  version,
  provenance: { title: PADDING },
  ...extra,
});

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'mm-metalog-'));
  mkdirSync(join(root, '.monomind', 'knowledge'), { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('document metadata log', () => {
  it('is never modified by a read, however large and stale it is', () => {
    // Over 1 MiB, almost every line dead.
    const lines = Array.from({ length: 800 }, (_, i) => JSON.stringify(record('a.md', i + 1)));
    writeFileSync(logFile(), `${lines.join('\n')}\n`);
    const past = new Date(Date.now() - 3_600_000);
    utimesSync(logFile(), past, past);
    const before = statSync(logFile());
    const bytes = readFileSync(logFile(), 'utf-8');

    for (let i = 0; i < 4; i++) {
      expect(listDocuments(root)).toHaveLength(1);
      expect(liveContentHashes(root).size).toBe(1);
      expect(findDocumentRecord(root, join(root, 'a.md'))?.version).toBe(800);
      expect(listDocumentVersions(root, join(root, 'a.md'))).toHaveLength(800);
    }

    const after = statSync(logFile());
    expect(after.ino).toBe(before.ino);
    expect(after.mtimeMs).toBe(before.mtimeMs);
    expect(readFileSync(logFile(), 'utf-8')).toBe(bytes);
  });

  it('compacts on a write once most lines are dead, keeping bounded history', async () => {
    appendMetadata(root, record('gone.md', 1));
    await removeDocument(join(root, 'gone.md'), 'shared', root);
    for (let v = 1; v <= 800; v++) appendMetadata(root, record('a.md', v));

    const lines = readFileSync(logFile(), 'utf-8').trim().split('\n');
    expect(lines.length).toBeLessThan(400);
    expect(listDocuments(root).map((d) => d.version)).toEqual([800]);
    const history = listDocumentVersions(root, join(root, 'a.md')).map((d) => d.version);
    expect(history.length).toBeGreaterThanOrEqual(20);
    expect(history.at(-1)).toBe(800);
    // A removed document stays removed, and its history is still on record.
    expect(
      readMetadataLog(root).filter((m) => m.filePath.endsWith('gone.md') && m.chunkCount >= 0),
    ).toHaveLength(1);
  });

  it('does not rewrite a large log whose lines are live', () => {
    for (let i = 0; i < 700; i++) appendMetadata(root, record(`doc-${i}.md`, 1));
    const inode = statSync(logFile()).ino;
    appendMetadata(root, record('one-more.md', 1));
    expect(statSync(logFile()).ino).toBe(inode);
    expect(listDocuments(root)).toHaveLength(701);
  });

  it('loses no record while several processes append, read and compact', {
    timeout: 180_000,
  }, async () => {
    const script = join(root, 'writer.mjs');
    writeFileSync(
      script,
      `import { pathToFileURL } from 'node:url';
const [modulePath, root, writer, count, startAt, padding] = process.argv.slice(2);
const index = await import(pathToFileURL(modulePath).href);
while (Date.now() < Number(startAt)) {}
for (let i = 0; i < Number(count); i++) {
  const base = { scope: 'shared', chunkCount: 1, size: 1, indexedAt: new Date().toISOString(),
    provenance: { title: 'x'.repeat(Number(padding)) } };
  // One record that must survive, and churn that keeps the dead-line ratio high.
  index.appendMetadata(root, { ...base, filePath: root + '/keep-' + writer + '-' + i,
    contentHash: 'keep-' + writer + '-' + i });
  for (let c = 0; c < 4; c++) index.appendMetadata(root, { ...base,
    filePath: root + '/churn-' + writer, contentHash: 'churn-' + writer + '-' + i + '-' + c });
  index.listDocuments(root);
}
`,
    );
    const writers = 4;
    const count = 120;
    const startAt = Date.now() + 5000;
    await Promise.all(
      Array.from(
        { length: writers },
        (_, w) =>
          new Promise<void>((resolve, reject) => {
            const child = spawn(
              process.execPath,
              [
                '--import',
                TSX,
                script,
                INDEX_MODULE,
                root,
                String(w),
                String(count),
                String(startAt),
                String(PADDING.length),
              ],
              { stdio: ['ignore', 'ignore', 'pipe'] },
            );
            let err = '';
            child.stderr.on('data', (d) => (err += d));
            child.on('error', reject);
            child.on('exit', (code) =>
              code === 0 ? resolve() : reject(new Error(`writer ${w}: ${code} ${err}`)),
            );
          }),
      ),
    );

    const live = liveContentHashes(root);
    for (let w = 0; w < writers; w++) {
      for (let i = 0; i < count; i++) expect(live.has(`keep-${w}-${i}`)).toBe(true);
      expect(live.has(`churn-${w}-${count - 1}-3`)).toBe(true);
    }
    expect(listDocuments(root)).toHaveLength(writers * count + writers);
    const total = readFileSync(logFile(), 'utf-8').trim().split('\n').length;
    expect(total).toBeLessThan(writers * count * 5);
  });
});
