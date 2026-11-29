/**
 * Document edits trigger the watcher, as documented, unless the rebuild would
 * not index them; the build's own report never does.
 */

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { writeIndexScope } from '../../src/pipeline/index-scope.js';
import { closeDb, openDb } from '../../src/storage/db.js';
import { MonographWatcher, type WatcherOptions } from '../../src/watch/watcher.js';

const DOCUMENTS = ['docs/a.md', 'docs/b.mdx', 'notes.txt', 'index.rst', 'paper.pdf', 'UPPER.MD'];

let repo: string;

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), 'mg-watch-docs-'));
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  rmSync(repo, { recursive: true, force: true });
});

function storeScope(scope: 'code' | 'all') {
  mkdirSync(join(repo, '.monomind'), { recursive: true });
  const db = openDb(join(repo, '.monomind', 'monograph.db'));
  writeIndexScope(db, scope);
  closeDb(db);
}

/** The relative paths announced after `files` change, one list per announcement. */
function announced(files: string[], options: WatcherOptions = {}): string[][] {
  const watcher = new MonographWatcher(repo, { debounceMs: 10, ...options });
  const batches: string[][] = [];
  watcher.on('monograph:updated', (paths: string[]) =>
    batches.push(paths.map((p) => p.slice(repo.length + 1))),
  );
  // What chokidar calls for each event, without depending on fs events arriving.
  const { handleChange } = watcher as unknown as { handleChange(path: string): void };
  for (const file of files) handleChange.call(watcher, join(repo, file));
  vi.advanceTimersByTime(10);
  return batches;
}

describe('MonographWatcher document changes', () => {
  it('announces them when no scope is stored', () => {
    expect(announced(DOCUMENTS)).toEqual([DOCUMENTS]);
  });

  it('announces them for an index that holds documents', () => {
    storeScope('all');

    expect(announced(DOCUMENTS)).toEqual([DOCUMENTS]);
  });

  it('ignores them for a code-only index', () => {
    storeScope('code');

    expect(announced(DOCUMENTS)).toEqual([]);
    expect(announced([...DOCUMENTS, 'src/a.ts'])).toEqual([['src/a.ts']]);
  });

  it('lets a stated scope win over the stored one', () => {
    storeScope('code');
    expect(announced(['docs/a.md'], { codeOnly: false })).toEqual([['docs/a.md']]);

    storeScope('all');
    expect(announced(['docs/a.md'], { codeOnly: true })).toEqual([]);
  });

  it('ignores files a build does not parse as documents', () => {
    expect(announced(['logo.png', 'data.json'])).toEqual([]);
  });

  it("ignores the build's own report", () => {
    expect(announced(['GRAPH_REPORT.md', 'docs/GRAPH_REPORT.md'])).toEqual([]);

    vi.stubEnv('MONOGRAPH_REPORT_PATH', 'docs/graph.md');
    expect(announced(['docs/graph.md'])).toEqual([]);

    vi.stubEnv('MONOGRAPH_REPORT_PATH', join(repo, 'report.txt'));
    expect(announced(['report.txt', 'docs/graph.md'])).toEqual([['docs/graph.md']]);
  });
});
