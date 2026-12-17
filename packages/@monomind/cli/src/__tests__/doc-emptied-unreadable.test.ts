/**
 * A file that is emptied loses its record. A file that cannot be read keeps its
 * last indexed text, reported by name and served marked as stale until a run
 * reads it again.
 *
 * Real bridge and store in a temp project, no embedding model.
 */

import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { zipSync } from 'fflate';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ingestCommand } from '../commands/doc-ingest.js';
import {
  ingestDirectory,
  ingestDocument,
  listDocuments,
  reconcileIndex,
  searchKnowledge,
} from '../knowledge/document-pipeline.js';
import { shutdownBridge } from '../memory/memory-bridge.js';

const ORIGINAL_CWD = process.cwd();
const ENV = ['MONOMIND_GLOBAL_BRAIN_DIR', 'MONOMIND_NO_LOCAL_EMBEDDINGS', 'MONOMIND_CWD'] as const;
const saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
const made: string[] = [];
const locked: string[] = [];
let root = '';

beforeEach(() => {
  const work = mkdtempSync(join(realpathSync(tmpdir()), 'mm-stale-'));
  made.push(work);
  root = join(work, 'project');
  mkdirSync(join(root, '.monomind'), { recursive: true });
  process.env.MONOMIND_GLOBAL_BRAIN_DIR = join(work, 'global-brain');
  process.env.MONOMIND_NO_LOCAL_EMBEDDINGS = '1';
  delete process.env.MONOMIND_CWD;
  process.chdir(root);
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const path of locked.splice(0)) chmodSync(path, 0o755);
  await shutdownBridge();
  process.chdir(ORIGINAL_CWD);
});

afterAll(() => {
  for (const k of ENV) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

const text = (marker: string) => `${marker} calibration notes. `.repeat(12);
const body = (marker: string) => `# Guide\n\n${text(marker)}\n`;
const odt = (marker: string) =>
  zipSync({ 'content.xml': new TextEncoder().encode(`<doc><p>${text(marker)}</p></doc>`) });

function write(file: string, content: string | Uint8Array): string {
  const full = join(root, file);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
  return full;
}

const rel = (file: string) => relative(root, file).replace(/\\/g, '/');
const indexed = () =>
  listDocuments(root)
    .map((m) => rel(m.filePath))
    .sort();
const sweep = () => ingestDirectory(root, 'shared', { rootDir: root });
const search = async (marker: string) =>
  (await searchKnowledge(`${marker} calibration`, { store: 'project', rootDir: root })).filter(
    (hit) => hit.text.includes(marker),
  );

describe('an emptied file', () => {
  it.each([
    ['nothing at all', ''],
    ['only blank lines', ' \n\n\t\n'],
  ])('loses its record when %s is left', async (_, left) => {
    write('a.md', body('amber'));
    await sweep();
    write('a.md', left);

    const result = await sweep();

    expect(indexed()).toEqual([]);
    expect(await search('amber')).toEqual([]);
    const [skipped] = result.results;
    expect(skipped).toMatchObject({ skipped: true, retired: true });
    expect(skipped.error).toMatch(/no text left/);
    const archive = /archived to (.+)\)/.exec(skipped.error!)![1];
    expect(readFileSync(archive, 'utf-8')).toContain('a.md');
  });

  it('loses its record when a document format is left with no text', async () => {
    write('a.odt', odt('amber'));
    await sweep();
    write('a.odt', zipSync({ 'content.xml': new TextEncoder().encode('<doc></doc>') }));

    await sweep();

    expect(indexed()).toEqual([]);
  });

  it('is indexed again once it has text', async () => {
    write('a.md', body('amber'));
    await sweep();
    write('a.md', '');
    await sweep();
    write('a.md', body('jade'));

    await sweep();

    expect(await search('jade')).toHaveLength(1);
  });

  it('is reported by a single-file ingest as removed, not as a failure', async () => {
    const file = write('a.md', body('amber'));
    await ingestDocument(file, 'shared', root);
    write('a.md', '');

    const outcome = await ingestCommand.action!({
      args: ['a.md'],
      flags: { _: [] },
      cwd: root,
      interactive: false,
    });

    expect(outcome?.success).toBe(true);
    expect(indexed()).toEqual([]);
  });
});

describe('a file that cannot be read', () => {
  it('keeps its record, and its results say they are stale', async () => {
    write('a.odt', odt('amber'));
    await sweep();
    write('a.odt', 'not a zip archive any more');

    const result = await sweep();

    expect(indexed()).toEqual(['a.odt']);
    expect(result.results[0]).toMatchObject({ unreadable: true, stale: true });
    expect(result.results[0].error).toMatch(/could not extract text.*marked stale/);
    const [hit] = await search('amber');
    expect(hit.text).toMatch(/^\[stale: /);
    const report = await reconcileIndex(root, { scope: 'shared' });
    expect(report.unreadable.map((u) => rel(u.filePath))).toEqual(['a.odt']);
  });

  it('is current again once a run reads it', async () => {
    write('a.odt', odt('amber'));
    await sweep();
    write('a.odt', 'broken');
    await sweep();
    write('a.odt', odt('amber'));

    await sweep();

    const [hit] = await search('amber');
    expect(hit.text).not.toMatch(/stale/);
    expect((await reconcileIndex(root, { scope: 'shared' })).unreadable).toEqual([]);
  });

  it('does not make a readable copy of the same text stale', async () => {
    write('a.odt', odt('amber'));
    write('b.odt', odt('amber'));
    await sweep();
    write('a.odt', 'broken');

    await sweep();

    const [hit] = await search('amber');
    expect(rel(hit.filePath)).toBe('b.odt');
    expect(hit.text).not.toMatch(/stale/);
  });

  it('is named by doc ingest, with the reason', async () => {
    write('a.odt', odt('amber'));
    await sweep();
    write('a.odt', 'broken');
    write('empty.md', '');
    const printed: string[] = [];
    for (const stream of [process.stdout, process.stderr]) {
      vi.spyOn(stream, 'write').mockImplementation((chunk) => {
        printed.push(String(chunk));
        return true;
      });
    }

    await ingestCommand.action!({ args: ['.'], flags: { _: [] }, cwd: root, interactive: false });
    vi.restoreAllMocks();

    const said = printed.join('');
    expect(said).toMatch(/a\.odt: could not extract text/);
    expect(said).toMatch(/empty\.md: no text extracted/);
  });

  // reason: chmod does not stop root from reading
  it.skipIf(process.getuid?.() === 0 || process.platform === 'win32')(
    'is marked stale when permission to read it is lost',
    async () => {
      const file = write('a.md', body('amber'));
      write('sub/b.md', body('jade'));
      await sweep();
      chmodSync(file, 0o000);
      chmodSync(join(root, 'sub'), 0o000);
      locked.push(file, join(root, 'sub'));

      const result = await sweep();

      expect(indexed()).toEqual(['a.md', 'sub/b.md']);
      expect(result.unreadableDirectories?.map(rel)).toEqual(['sub']);
      expect((await search('amber'))[0].text).toMatch(/^\[stale: /);
      expect((await search('jade'))[0].text).toMatch(/^\[stale: /);
    },
  );
});
