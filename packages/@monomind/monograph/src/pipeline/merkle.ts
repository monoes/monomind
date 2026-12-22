import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { relative, sep } from 'node:path';
import type { MonographDb } from '../storage/db.js';
import { merkleHasTree, readMerkleRootHash, readStoredMerkleTree } from './merkle-store.js';
import { listScanFiles } from './phases/scan.js';

export {
  applyMerkleDiff,
  ensureMerkleTable,
  MERKLE_ROOT_KEY,
  merkleHasTree,
  readAllMerkleParseErrors,
  readAllMerkleUnresolvedSpecs,
  readMerkleRootHash,
  readStoredMerkleTree,
  saveMerkleTree,
  setMerkleParseErrors,
  setMerkleUnresolvedSpecs,
} from './merkle-store.js';

export interface MerkleFileEntry {
  path: string;
  parentDir: string;
  hash: string;
  mtimeMs: number;
  size: number;
}

export interface MerkleDirEntry {
  path: string;
  parentDir: string;
  hash: string;
  childDirs: string[];
  childFiles: string[];
}

export interface MerkleTree {
  rootHash: string;
  files: Map<string, MerkleFileEntry>;
  dirs: Map<string, MerkleDirEntry>;
}

export interface MerkleWalkOptions {
  codeOnly?: boolean;
  ignore?: string[];
  includeToolAssets?: boolean;
  /** Relative paths whose content must be hashed even if mtime+size match stored entries. */
  forceHashPaths?: ReadonlySet<string>;
}

export interface MerkleSnapshotDelta {
  added: string[];
  modified: string[];
  deleted: string[];
  dirtyDirs: string[];
  removedDirs: string[];
}

export interface MerkleDiff extends MerkleSnapshotDelta {
  rootHash: string;
  storedRootHash: string | null;
  unchanged: boolean;
  hasStoredTree: boolean;
  tree: MerkleTree;
}

function parentOf(relPath: string): string {
  const idx = relPath.lastIndexOf('/');
  return idx === -1 ? '' : relPath.slice(0, idx);
}

function baseOf(relPath: string): string {
  const idx = relPath.lastIndexOf('/');
  return idx === -1 ? relPath : relPath.slice(idx + 1);
}

function hashFileContent(absPath: string): string | null {
  try {
    return createHash('sha256').update(readFileSync(absPath)).digest('hex');
  } catch {
    return null;
  }
}

// ── Tree construction ────────────────────────────────────────────────────────

function finalizeTree(files: Map<string, MerkleFileEntry>): MerkleTree {
  const childFilesByDir = new Map<string, string[]>();
  const childDirsByDir = new Map<string, Set<string>>();
  const allDirs = new Set<string>(['']);

  for (const rel of files.keys()) {
    const dir = parentOf(rel);
    const list = childFilesByDir.get(dir);
    if (list) list.push(rel);
    else childFilesByDir.set(dir, [rel]);

    let cur = dir;
    while (cur !== '') {
      allDirs.add(cur);
      const up = parentOf(cur);
      allDirs.add(up);
      let sub = childDirsByDir.get(up);
      if (!sub) {
        sub = new Set();
        childDirsByDir.set(up, sub);
      }
      sub.add(cur);
      cur = up;
    }
  }

  const orderedDirs = [...allDirs].sort((a, b) => {
    const da = a === '' ? 0 : a.split('/').length;
    const db = b === '' ? 0 : b.split('/').length;
    return db - da || (a < b ? -1 : a > b ? 1 : 0);
  });

  const dirs = new Map<string, MerkleDirEntry>();
  for (const dir of orderedDirs) {
    const childFiles = (childFilesByDir.get(dir) ?? []).sort();
    const childDirs = [...(childDirsByDir.get(dir) ?? [])].sort();
    const hasher = createHash('sha256');
    for (const sub of childDirs) {
      hasher.update(`dir:${baseOf(sub)}:${dirs.get(sub)!.hash}\n`);
    }
    for (const file of childFiles) {
      hasher.update(`file:${baseOf(file)}:${files.get(file)!.hash}\n`);
    }
    dirs.set(dir, {
      path: dir,
      parentDir: dir === '' ? '' : parentOf(dir),
      hash: hasher.digest('hex'),
      childDirs,
      childFiles,
    });
  }

  return { rootHash: dirs.get('')!.hash, files, dirs };
}

/**
 * Hash the files a build would index into a per-directory Merkle tree, without
 * spawning `git status`. Unchanged files matching stored mtime+size reuse their
 * stored hash.
 */
export function buildMerkleTree(
  repoPath: string,
  options: MerkleWalkOptions = {},
  stored?: MerkleTree | null,
): MerkleTree {
  const { codeOnly = false, ignore = [], includeToolAssets = false, forceHashPaths } = options;
  const { files } = listScanFiles(repoPath, ignore, includeToolAssets, codeOnly);
  return buildMerkleTreeFromFiles(
    repoPath,
    files.map((f) => f.path),
    stored,
    { forceHashPaths },
  );
}

/**
 * Build a MerkleTree from an explicit list of scanned absolute file paths
 * so the persisted tree matches `scanPhase` exactly.
 */
export function buildMerkleTreeFromFiles(
  repoPath: string,
  absFilePaths: string[],
  stored?: MerkleTree | null,
  options: {
    forceHashPaths?: ReadonlySet<string>;
    /** A file written after this time gets no hash, so the next diff reports it. */
    changedSince?: number;
  } = {},
): MerkleTree {
  const { forceHashPaths, changedSince = Number.POSITIVE_INFINITY } = options;
  const files = new Map<string, MerkleFileEntry>();
  for (const absPath of absFilePaths) {
    let stat: ReturnType<typeof lstatSync>;
    try {
      stat = lstatSync(absPath);
    } catch {
      continue;
    }
    const rel = relative(repoPath, absPath).split(sep).join('/');
    const prev = stored?.files.get(rel);
    const canReuse =
      prev !== undefined &&
      prev.mtimeMs === stat.mtimeMs &&
      prev.size === stat.size &&
      !forceHashPaths?.has(rel);
    const late = stat.mtimeMs > changedSince;
    const hash = late ? '' : canReuse ? prev.hash : hashFileContent(absPath);
    if (hash === null) continue;
    files.set(rel, {
      path: rel,
      parentDir: parentOf(rel),
      hash,
      mtimeMs: late ? -1 : stat.mtimeMs,
      size: stat.size,
    });
  }
  return finalizeTree(files);
}

// ── Tree diffing (subtree pruning) ───────────────────────────────────────────

/**
 * Top-down recursive diff between two Merkle snapshots. Subtrees whose directory
 * hash matches are skipped in O(1) without descending.
 */
export function diffMerkleSnapshots(prev: MerkleTree, next: MerkleTree): MerkleSnapshotDelta {
  const added: string[] = [];
  const modified: string[] = [];
  const deleted: string[] = [];
  const dirtyDirs: string[] = [];
  const removedDirs: string[] = [];

  function collectAllDeleted(dirPath: string): void {
    const d = prev.dirs.get(dirPath);
    if (!d) return;
    if (dirPath !== '') removedDirs.push(dirPath);
    for (const f of d.childFiles) deleted.push(f);
    for (const sub of d.childDirs) collectAllDeleted(sub);
  }

  function collectAllAdded(dirPath: string): void {
    const d = next.dirs.get(dirPath);
    if (!d) return;
    dirtyDirs.push(dirPath);
    for (const f of d.childFiles) added.push(f);
    for (const sub of d.childDirs) collectAllAdded(sub);
  }

  function visit(dirPath: string): void {
    const prevDir = prev.dirs.get(dirPath);
    const nextDir = next.dirs.get(dirPath);
    if (prevDir && nextDir && prevDir.hash === nextDir.hash) return;
    if (!prevDir && nextDir) {
      collectAllAdded(dirPath);
      return;
    }
    if (prevDir && !nextDir) {
      collectAllDeleted(dirPath);
      return;
    }
    if (!prevDir || !nextDir) return;

    dirtyDirs.push(dirPath);
    const prevFiles = new Set(prevDir.childFiles);
    const nextFiles = new Set(nextDir.childFiles);
    for (const f of nextFiles) {
      if (!prevFiles.has(f)) added.push(f);
      else if (prev.files.get(f)?.hash !== next.files.get(f)?.hash) modified.push(f);
    }
    for (const f of prevFiles) {
      if (!nextFiles.has(f)) deleted.push(f);
    }
    for (const sub of new Set([...prevDir.childDirs, ...nextDir.childDirs])) visit(sub);
  }

  visit('');
  added.sort();
  modified.sort();
  deleted.sort();
  dirtyDirs.sort();
  removedDirs.sort();
  return { added, modified, deleted, dirtyDirs, removedDirs };
}

/**
 * Discover dirty files against the persisted Merkle tree in `db` without spawning git.
 */
export function diffMerkleTree(
  db: MonographDb,
  repoPath: string,
  options: MerkleWalkOptions = {},
): MerkleDiff {
  const hasStoredTree = merkleHasTree(db);
  const storedRootHash = hasStoredTree ? readMerkleRootHash(db) : null;
  const stored = hasStoredTree ? readStoredMerkleTree(db) : null;
  const next = buildMerkleTree(repoPath, options, stored);

  if (!stored) {
    return {
      added: [...next.files.keys()].sort(),
      modified: [],
      deleted: [],
      dirtyDirs: [...next.dirs.keys()].sort(),
      removedDirs: [],
      rootHash: next.rootHash,
      storedRootHash: null,
      unchanged: false,
      hasStoredTree: false,
      tree: next,
    };
  }

  const delta = diffMerkleSnapshots(stored, next);
  const unchanged =
    delta.added.length === 0 &&
    delta.modified.length === 0 &&
    delta.deleted.length === 0 &&
    storedRootHash === next.rootHash;

  return {
    ...delta,
    rootHash: next.rootHash,
    storedRootHash,
    unchanged,
    hasStoredTree: true,
    tree: next,
  };
}
