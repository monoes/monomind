import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { hasPendingGlobalPhases } from '../../src/pipeline/incremental-sync.js';
import { merkleHasTree, readMerkleRootHash } from '../../src/pipeline/merkle.js';
import {
  buildAsync,
  buildIncrementalAsync,
  discoverDirtyFiles,
  runGlobalPhasesAsync,
} from '../../src/pipeline/orchestrator.js';
import { closeDb, openDb } from '../../src/storage/db.js';
import type { PipelineProgress } from '../../src/types.js';

let repo: string;
const dbPath = () => join(repo, '.monomind', 'monograph.db');
const reportPath = () => join(repo, '.monomind', 'GRAPH_REPORT.md');

function write(rel: string, content: string): void {
  const full = join(repo, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
}

function withDb<T>(fn: (db: ReturnType<typeof openDb>) => T): T {
  const db = openDb(dbPath());
  try {
    return fn(db);
  } finally {
    closeDb(db);
  }
}

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), 'monograph-inc-sync-'));
  write('src/math.ts', 'export function add(a: number, b: number): number { return a + b; }\n');
  write('src/barrel.ts', "export { add } from './math.js';\n");
  write(
    'src/app.ts',
    "import { add } from './barrel.js';\nexport function run(): number { return add(1, 2); }\n",
  );
  write(
    'src/unrelated.ts',
    'export function unrelated(): string { return "never touched"; }\n',
  );
  write(
    'src/__tests__/math.test.ts',
    "import { add } from '../math.js';\nexport function testAdd() { return add(2, 3); }\n",
  );
});

afterEach(() => {
  rmSync(repo, { recursive: true, force: true });
});

describe('Merkle-driven incremental sync & deferred global phases', () => {
  it('persists the Merkle tree on full build and discovers dirty files without git', async () => {
    const res = await buildAsync(repo, { codeOnly: true });
    expect(res.status).toBe('built');

    const rootBefore = withDb((db) => {
      expect(merkleHasTree(db)).toBe(true);
      expect(hasPendingGlobalPhases(db)).toBe(false);
      return readMerkleRootHash(db);
    });
    expect(rootBefore).toBeTruthy();

    const cleanDiff = discoverDirtyFiles(repo, { codeOnly: true });
    expect(cleanDiff.unchanged).toBe(true);

    write(
      'src/math.ts',
      'export function add(a: number, b: number): number { return a + b + 1; }\nexport function mul(a: number, b: number): number { return a * b; }\n',
    );
    const dirtyDiff = discoverDirtyFiles(repo, { codeOnly: true });
    expect(dirtyDiff.unchanged).toBe(false);
    expect(dirtyDiff.modified).toEqual(['src/math.ts']);
  });

  it('re-parses and re-links only changed files + 1-hop reverse importers/callers and defers global phases', async () => {
    await buildAsync(repo, { codeOnly: true });
    const reportMtimeBefore = existsSync(reportPath()) ? statSync(reportPath()).mtimeMs : 0;

    write(
      'src/math.ts',
      'export function add(a: number, b: number): number { return a + b + 1; }\nexport function sub(a: number, b: number): number { return a - b; }\n',
    );

    const events: PipelineProgress[] = [];
    const res = await buildIncrementalAsync(repo, [join(repo, 'src/math.ts')], {
      codeOnly: true,
      onProgress: (p) => events.push(p),
    });
    expect(res?.status).toBe('built');

    // Global phases were deferred: communities did not run, GRAPH_REPORT.md was not rewritten,
    // and global_phases_pending is marked in index_meta.
    expect(events.some((e) => e.phase === 'communities')).toBe(false);
    expect(events.some((e) => e.phase === 'god-nodes')).toBe(false);
    if (reportMtimeBefore > 0) {
      expect(statSync(reportPath()).mtimeMs).toBe(reportMtimeBefore);
    }
    expect(withDb((db) => hasPendingGlobalPhases(db))).toBe(true);

    // Scoped incremental sync reported re-parsing 1 file (not all 5 files)
    const incEvent = events.find((e) => e.phase === 'incremental');
    expect(incEvent?.message).toContain('1 changed');

    // New symbol `sub` is present and cross-file CALLS/IMPORTS/TESTS edges are preserved.
    withDb((db) => {
      const names = (
        db.prepare('SELECT name FROM nodes WHERE file_path = ?').all('src/math.ts') as {
          name: string;
        }[]
      ).map((r) => r.name);
      expect(names).toContain('add');
      expect(names).toContain('sub');

      const calls = db
        .prepare(
          `SELECT s.file_path AS src_file, t.file_path AS tgt_file, t.name AS tgt_name
           FROM edges e
           JOIN nodes s ON s.id = e.source_id
           JOIN nodes t ON t.id = e.target_id
           WHERE e.relation = 'CALLS'`,
        )
        .all() as Array<{ src_file: string; tgt_file: string; tgt_name: string }>;
      expect(
        calls.some(
          (e) => e.src_file === 'src/app.ts' && e.tgt_file === 'src/math.ts' && e.tgt_name === 'add',
        ),
      ).toBe(true);

      const tests = db
        .prepare("SELECT source_id, target_id FROM edges WHERE relation = 'TESTS'")
        .all() as { source_id: string; target_id: string }[];
      expect(tests.length).toBeGreaterThan(0);
    });

    // Running the idle global step executes communities + GRAPH_REPORT and clears pending flag.
    const idleEvents: PipelineProgress[] = [];
    const idleRes = await runGlobalPhasesAsync(repo, {
      codeOnly: true,
      onProgress: (p) => idleEvents.push(p),
    });
    expect(idleRes.status).toBe('built');
    expect(idleEvents.some((e) => e.phase === 'communities')).toBe(true);
    expect(existsSync(reportPath())).toBe(true);
    expect(withDb((db) => hasPendingGlobalPhases(db))).toBe(false);
  });

  it('re-links existing broken imports when a missing file is added back', async () => {
    await buildAsync(repo, { codeOnly: true });

    // Delete src/math.ts so barrel & math.test have unresolved imports
    unlinkSync(join(repo, 'src/math.ts'));
    await buildIncrementalAsync(repo, [join(repo, 'src/math.ts')], { codeOnly: true });

    withDb((db) => {
      const calls = db
        .prepare("SELECT COUNT(*) AS n FROM edges WHERE relation = 'CALLS'")
        .get() as { n: number };
      expect(calls.n).toBe(0);
    });

    // Recreate src/math.ts without touching barrel.ts or app.ts or math.test.ts
    write('src/math.ts', 'export function add(a: number, b: number): number { return a + b; }\n');
    await buildIncrementalAsync(repo, [join(repo, 'src/math.ts')], { codeOnly: true });

    withDb((db) => {
      const calls = db
        .prepare(
          `SELECT s.file_path AS src_file, t.file_path AS tgt_file, t.name AS tgt_name
           FROM edges e
           JOIN nodes s ON s.id = e.source_id
           JOIN nodes t ON t.id = e.target_id
           WHERE e.relation = 'CALLS'`,
        )
        .all() as Array<{ src_file: string; tgt_file: string; tgt_name: string }>;
      expect(
        calls.some(
          (e) => e.src_file === 'src/app.ts' && e.tgt_file === 'src/math.ts' && e.tgt_name === 'add',
        ),
      ).toBe(true);
      expect(
        calls.some(
          (e) =>
            e.src_file === 'src/__tests__/math.test.ts' &&
            e.tgt_file === 'src/math.ts' &&
            e.tgt_name === 'add',
        ),
      ).toBe(true);
    });
  });

  it('skips work when Merkle tree detects no actual content changes', async () => {
    await buildAsync(repo, { codeOnly: true });
    const res = await buildIncrementalAsync(repo, [join(repo, 'src/math.ts')], { codeOnly: true });
    expect(res).toMatchObject({ status: 'skipped', reason: 'fresh' });
  });
});
