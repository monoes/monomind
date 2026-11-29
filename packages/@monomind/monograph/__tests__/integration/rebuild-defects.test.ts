/**
 * #871: the ways a normal build used to differ from a clean one — a parse cache
 * written by an older extractor or recorded against the wrong file version,
 * documents frozen by a scope change, PDF rows swept as deleted files.
 */
import { readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { extractorFingerprint } from '../../src/cache/extractor-fingerprint.js';
import { readIndexScope } from '../../src/pipeline/index-scope.js';
import { readManifest } from '../../src/pipeline/manifest.js';
import { buildAsync } from '../../src/pipeline/orchestrator.js';
import type { PipelineContext } from '../../src/pipeline/types.js';
import { insertEdges } from '../../src/storage/edge-store.js';
import { insertNodes } from '../../src/storage/node-store.js';
import {
  cleanSnapshot,
  makeRepo,
  removeRepo,
  snapshot,
  withDb,
  writeFiles,
} from './rebuild-fixture.js';

const state = vi.hoisted(() => ({
  afterParse: undefined as ((path: string) => void) | undefined,
  pdfDelayMs: 0,
}));

// Lets a test change a file while the build is parsing it.
vi.mock('../../src/parsers/loader.js', async (importOriginal) => {
  const loader = await importOriginal<typeof import('../../src/parsers/loader.js')>();
  return {
    ...loader,
    parseFile: async (...args: Parameters<typeof loader.parseFile>) => {
      const result = await loader.parseFile(...args);
      state.afterParse?.(args[0]);
      return result;
    },
  };
});

// The PDF library is optional; this stands in for it. Its rows may land before
// the other phases or, as with the library's first import, long after them.
vi.mock('../../src/pipeline/phases/pdf-parse.js', () => ({
  pdfParsePhase: {
    name: 'pdf-parse',
    deps: ['structure'],
    execute: async (ctx: PipelineContext) => {
      if (state.pdfDelayMs) await new Promise((r) => setTimeout(r, state.pdfDelayMs));
      if (ctx.options.codeOnly) return {};
      const pdfs = readdirSync(ctx.repoPath).filter((f) => f.endsWith('.pdf'));
      for (const file of pdfs) {
        insertNodes(ctx.db, [
          { id: `f:${file}`, label: 'File', name: file, filePath: file, isExported: false },
          {
            id: `s:${file}`,
            label: 'Section',
            name: `${file} §1`,
            filePath: file,
            startLine: 0,
            isExported: false,
          },
        ] as never);
        insertEdges(ctx.db, [
          {
            id: `d:${file}`,
            sourceId: `f:${file}`,
            targetId: `s:${file}`,
            relation: 'DEFINES',
            confidence: 'EXTRACTED',
            confidenceScore: 1,
          },
        ]);
      }
      return {};
    },
  },
}));

const repos: string[] = [];
const newRepo = (files: Record<string, string>): string => {
  const repo = makeRepo(files);
  repos.push(repo);
  return repo;
};

afterEach(() => {
  state.afterParse = undefined;
  while (repos.length > 0) removeRepo(repos.pop() as string);
});

const names = (repo: string, file: string): string[] =>
  withDb(repo, (db) =>
    (db.prepare('SELECT name FROM nodes WHERE file_path = ?').all(file) as { name: string }[])
      .map((r) => r.name)
      .sort(),
  );

type Entry = Record<string, unknown> & { nodes: Record<string, unknown>[] };

/** Rewrites every parse-cache entry, as another version of the extractor would. */
function rewriteCache(repo: string, change: (entry: Entry) => void): void {
  const dir = join(repo, '.monomind', 'parse-cache');
  for (const file of readdirSync(dir)) {
    const entry = JSON.parse(readFileSync(join(dir, file), 'utf8')) as Entry;
    change(entry);
    writeFileSync(join(dir, file), JSON.stringify(entry));
  }
}

const closure = {
  id: 'old:closure',
  label: 'Function',
  name: '(x) => x + 1',
  filePath: 'a.ts',
  startLine: 1,
  isExported: false,
};

const SOURCE = 'export function a(xs){ return xs.map((x)=>x+1).filter((y)=>y>0) }\n';

describe('an upgraded extractor (#871)', () => {
  it.each([
    [
      'published 2.25.0',
      (entry: Entry) => {
        entry.cacheVersion = 1;
        delete entry.extractor;
      },
    ],
    [
      'any other extractor build',
      (entry: Entry) => {
        entry.extractor = 'another-build';
      },
    ],
  ])('never replays what %s cached, and purges its rows', async (_label, asOlder) => {
    const repo = newRepo({ 'a.ts': SOURCE });
    await buildAsync(repo);
    rewriteCache(repo, (entry) => {
      asOlder(entry);
      entry.nodes.push(closure);
    });
    withDb(repo, (db) => insertNodes(db, [closure as never]));

    await buildAsync(repo);

    expect(names(repo, 'a.ts')).not.toContain(closure.name);
    expect(snapshot(repo)).toEqual(await cleanSnapshot(repo));
  });

  it('is recorded in the manifest', async () => {
    const repo = newRepo({ 'a.ts': SOURCE });
    await buildAsync(repo);

    expect(withDb(repo, (db) => readManifest(db)?.extractor)).toBe(extractorFingerprint());
    expect(extractorFingerprint()).toMatch(/^\d+\.\d+\.\d+.*\+[0-9a-f]{16}$/);
  });
});

describe('the parse cache matches the file it describes (#871)', () => {
  it('re-reads a file that changed while it was being parsed', async () => {
    const repo = newRepo({ 'a.ts': 'export function before(){}\n' });
    state.afterParse = (path) => {
      if (basename(path) === 'a.ts') writeFileSync(path, 'export function afterwards(){}\n');
    };
    await buildAsync(repo);
    state.afterParse = undefined;

    await buildAsync(repo);

    expect(names(repo, 'a.ts')).toContain('afterwards');
    expect(snapshot(repo)).toEqual(await cleanSnapshot(repo));
  });

  it('applies a lowered size limit to cached files', async () => {
    const repo = newRepo({ 'a.ts': `export function big(){}\n${'// x\n'.repeat(100)}` });
    await buildAsync(repo);

    await buildAsync(repo, { maxFileSizeBytes: 100 });

    expect(names(repo, 'a.ts')).not.toContain('big');
    expect(snapshot(repo)).toEqual(await cleanSnapshot(repo, { maxFileSizeBytes: 100 }));
  });

  it('keeps reporting a file that parsed with errors', async () => {
    const repo = newRepo({ 'bad.ts': 'export function ok(){}\nfunction (((\n' });
    await buildAsync(repo);
    await buildAsync(repo);

    expect(withDb(repo, (db) => readManifest(db)?.parseWarnings.count)).toBeGreaterThan(0);
    expect(snapshot(repo)).toEqual(await cleanSnapshot(repo));
  });
});

describe('index scope changes (#871)', () => {
  const docs = {
    'a.ts': 'export function a(){}\n',
    'edited.md': '# Old edited\n\ntext #old\n',
    'deleted.md': '# Old deleted\n\ntext\n',
  };

  it('leaves no frozen document behind after narrowing to code', async () => {
    const repo = newRepo(docs);
    await buildAsync(repo);
    await buildAsync(repo, { codeOnly: true });
    expect(snapshot(repo)).toEqual(await cleanSnapshot(repo, { codeOnly: true }));
    writeFiles(repo, { 'edited.md': '# New edited\n\ntext\n' });
    rmSync(join(repo, 'deleted.md'));

    for (const force of [false, true]) {
      await buildAsync(repo, { force });
      expect(withDb(repo, readIndexScope)).toBe('code');
      expect(names(repo, 'edited.md')).toEqual([]);
      expect(names(repo, 'deleted.md')).toEqual([]);
    }

    await buildAsync(repo, { codeOnly: false });
    expect(names(repo, 'edited.md')).toContain('New edited');
    expect(snapshot(repo)).toEqual(await cleanSnapshot(repo));
  });

  it('keeps the stored scope when codeOnly is passed as undefined', async () => {
    const repo = newRepo(docs);
    await buildAsync(repo, { codeOnly: true });

    await buildAsync(repo, { codeOnly: undefined });

    expect(withDb(repo, readIndexScope)).toBe('code');
  });
});

describe('rows from optional document phases (#871)', () => {
  it.each([0, 100])('keeps PDF chunks, clustered, when they take %i ms', async (delayMs) => {
    state.pdfDelayMs = delayMs;
    const repo = newRepo({ 'a.ts': 'export function a(){}\n', 'paper.pdf': '%PDF-1.4\n' });
    for (let i = 0; i < 2; i++) {
      await buildAsync(repo);
      expect(names(repo, 'paper.pdf')).toEqual(['paper.pdf', 'paper.pdf §1']);
      const unclustered = withDb(repo, (db) =>
        db
          .prepare("SELECT id FROM nodes WHERE file_path = 'paper.pdf' AND community_id IS NULL")
          .all(),
      );
      expect(unclustered).toEqual([]);
    }
    expect(snapshot(repo)).toEqual(await cleanSnapshot(repo));
  });

  it('keeps LLM-inferred concept relations until --force or a code-only build', async () => {
    const repo = newRepo({ 'a.ts': 'export function a(){}\n', 'n.md': '# N\n' });
    await buildAsync(repo);
    const relations = () =>
      withDb(repo, (db) => db.prepare("SELECT id FROM edges WHERE relation = 'USES'").all().length);
    const seed = () =>
      withDb(repo, (db) => {
        const concept = (id: string) => ({
          id,
          label: 'Concept' as const,
          name: id,
          isExported: false,
          properties: { source: 'llm' },
        });
        insertNodes(db, [concept('c1'), concept('c2')] as never);
        insertEdges(db, [
          {
            id: 'llm-uses',
            sourceId: 'c1',
            targetId: 'c2',
            relation: 'USES',
            confidence: 'INFERRED',
            confidenceScore: 0.5,
          },
        ]);
      });
    seed();

    await buildAsync(repo);
    expect(relations()).toBe(1);

    for (const options of [{ force: true }, { codeOnly: true }]) {
      seed();
      await buildAsync(repo, options);
      expect(relations()).toBe(0);
    }
  });
});
