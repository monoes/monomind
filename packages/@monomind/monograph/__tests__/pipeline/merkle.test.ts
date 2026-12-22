import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  applyMerkleDiff,
  buildMerkleTree,
  diffMerkleSnapshots,
  diffMerkleTree,
  ensureMerkleTable,
  readMerkleRootHash,
  readStoredMerkleTree,
  saveMerkleTree,
} from '../../src/pipeline/merkle.js';
import { closeDb, openDb } from '../../src/storage/db.js';

let repo: string;
const dbPath = () => join(repo, '.monomind', 'monograph.db');

function write(rel: string, content: string): void {
  const full = join(repo, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
}

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), 'monograph-merkle-'));
  write('src/a/one.ts', 'export const one = 1;\n');
  write('src/a/two.ts', 'export const two = 2;\n');
  write('src/b/three.ts', 'export const three = 3;\n');
  write('docs/readme.md', '# Docs\n');
});

afterEach(() => {
  rmSync(repo, { recursive: true, force: true });
});

describe('per-directory Merkle hash tree', () => {
  it('persists directory and file hashes in monograph.db and detects no-op cleanly without git', () => {
    const db = openDb(dbPath());
    try {
      ensureMerkleTable(db);
      const tree = buildMerkleTree(repo, { codeOnly: false });
      saveMerkleTree(db, tree);

      expect(readMerkleRootHash(db)).toBe(tree.rootHash);
      const stored = readStoredMerkleTree(db);
      expect(stored.dirs.has('')).toBe(true);
      expect(stored.dirs.has('src')).toBe(true);
      expect(stored.dirs.has('src/a')).toBe(true);
      expect(stored.dirs.has('src/b')).toBe(true);
      expect(stored.dirs.has('docs')).toBe(true);
      expect(stored.files.size).toBe(4);

      const diff = diffMerkleTree(db, repo, { codeOnly: false });
      expect(diff.unchanged).toBe(true);
      expect(diff.added).toEqual([]);
      expect(diff.modified).toEqual([]);
      expect(diff.deleted).toEqual([]);
      expect(diff.dirtyDirs).toEqual([]);
      expect(diff.rootHash).toBe(tree.rootHash);
    } finally {
      closeDb(db);
    }
  });

  it('invalidates only ancestor directory hashes when a file changes', () => {
    const db = openDb(dbPath());
    try {
      const initial = buildMerkleTree(repo, { codeOnly: false });
      saveMerkleTree(db, initial);
      const dirBHashBefore = initial.dirs.get('src/b')?.hash;
      const docsHashBefore = initial.dirs.get('docs')?.hash;

      write('src/a/one.ts', 'export const one = 100;\n');
      const diff = diffMerkleTree(db, repo, { codeOnly: false });

      expect(diff.unchanged).toBe(false);
      expect(diff.modified).toEqual(['src/a/one.ts']);
      expect(diff.added).toEqual([]);
      expect(diff.deleted).toEqual([]);
      expect(diff.dirtyDirs.sort()).toEqual(['', 'src', 'src/a']);
      expect(diff.tree.dirs.get('src/b')?.hash).toBe(dirBHashBefore);
      expect(diff.tree.dirs.get('docs')?.hash).toBe(docsHashBefore);

      applyMerkleDiff(db, diff);
      expect(readMerkleRootHash(db)).toBe(diff.rootHash);
      const after = diffMerkleTree(db, repo, { codeOnly: false });
      expect(after.unchanged).toBe(true);
    } finally {
      closeDb(db);
    }
  });

  it('detects added and deleted files and prunes deleted rows on apply', () => {
    const db = openDb(dbPath());
    try {
      saveMerkleTree(db, buildMerkleTree(repo, { codeOnly: false }));

      write('src/c/new.ts', 'export const added = true;\n');
      unlinkSync(join(repo, 'src/b/three.ts'));

      const diff = diffMerkleTree(db, repo, { codeOnly: false });
      expect(diff.added).toEqual(['src/c/new.ts']);
      expect(diff.deleted).toEqual(['src/b/three.ts']);
      expect(diff.modified).toEqual([]);

      applyMerkleDiff(db, diff);
      const stored = readStoredMerkleTree(db);
      expect(stored.files.has('src/c/new.ts')).toBe(true);
      expect(stored.files.has('src/b/three.ts')).toBe(false);
      expect(stored.dirs.has('src/b')).toBe(false);
      expect(stored.dirs.has('src/c')).toBe(true);
    } finally {
      closeDb(db);
    }
  });

  it('ignores mtime-only touches when file content hash is unchanged', () => {
    const db = openDb(dbPath());
    try {
      saveMerkleTree(db, buildMerkleTree(repo, { codeOnly: false }));
      const target = join(repo, 'src/a/one.ts');
      const future = new Date(Date.now() + 10_000);
      utimesSync(target, future, future);

      const diff = diffMerkleTree(db, repo, { codeOnly: false });
      expect(diff.unchanged).toBe(true);
      expect(diff.modified).toEqual([]);
    } finally {
      closeDb(db);
    }
  });

  it('respects .gitignore, .monographignore, sensitive patterns, and codeOnly', () => {
    execFileSync('git', ['init', '-q', repo]);
    write('.gitignore', 'ignored-dir/\n*.log\n');
    write('ignored-dir/skip.ts', 'export const x = 1;\n');
    write('debug.log', 'log line\n');
    write('.env', 'SECRET=nope\n');
    write('.monographignore', 'src/b/\n!ignored-dir/rescued.ts\n');
    write('ignored-dir/rescued.ts', 'export const rescued = 1;\n');

    const fullTree = buildMerkleTree(repo, { codeOnly: false });
    expect(fullTree.files.has('ignored-dir/skip.ts')).toBe(false);
    expect(fullTree.files.has('debug.log')).toBe(false);
    expect(fullTree.files.has('.env')).toBe(false);
    expect(fullTree.files.has('src/b/three.ts')).toBe(false);
    expect(fullTree.files.has('ignored-dir/rescued.ts')).toBe(true);
    expect(fullTree.files.has('docs/readme.md')).toBe(true);

    const codeTree = buildMerkleTree(repo, { codeOnly: true });
    expect(codeTree.files.has('docs/readme.md')).toBe(false);
    expect(codeTree.files.has('src/a/one.ts')).toBe(true);
  });

  it('diffMerkleSnapshots skips subtrees whose directory hash matches', () => {
    const prev = buildMerkleTree(repo, { codeOnly: false });
    write('src/a/two.ts', 'export const two = 222;\n');
    const next = buildMerkleTree(repo, { codeOnly: false });

    const delta = diffMerkleSnapshots(prev, next);
    expect(delta.modified).toEqual(['src/a/two.ts']);
    expect(delta.added).toEqual([]);
    expect(delta.deleted).toEqual([]);
    expect(delta.dirtyDirs.sort()).toEqual(['', 'src', 'src/a']);
  });
});
