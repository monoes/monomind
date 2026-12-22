import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { extname, join, relative, sep } from 'node:path';
import micromatch from 'micromatch';
import { isSupportedExtension } from '../parsers/loader.js';
import { isSensitiveFile } from '../security/sensitive-files.js';
import type { MonographDb } from '../storage/db.js';
import { merkleHasTree, readMerkleRootHash, readStoredMerkleTree } from './merkle-store.js';
import { DEFAULT_IGNORE, GENERATED_PATTERNS } from './scan-excludes.js';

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

const BINARY_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.svg',
  '.ico',
  '.woff',
  '.woff2',
  '.ttf',
  '.eot',
  '.mp3',
  '.mp4',
  '.zip',
  '.gz',
  '.tar',
  '.pdf',
  '.exe',
  '.dll',
  '.so',
  '.dylib',
  '.class',
  '.jar',
]);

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

// ── .gitignore / .monographignore matching (no git subprocess) ───────────────

interface IgnoreRule {
  baseDir: string;
  pattern: string;
  dirOnly: boolean;
  negated: boolean;
  anchored: boolean;
}

function parseGitignoreFile(filePath: string, baseDir: string): IgnoreRule[] {
  if (!existsSync(filePath)) return [];
  let raw: string;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch {
    return [];
  }
  const rules: IgnoreRule[] = [];
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    let body = line;
    const negated = body.startsWith('!');
    if (negated) body = body.slice(1);
    const dirOnly = body.endsWith('/');
    if (dirOnly) body = body.slice(0, -1);
    const leadingSlash = body.startsWith('/');
    if (leadingSlash) body = body.slice(1);
    if (!body) continue;
    const anchored = leadingSlash || body.includes('/');
    rules.push({ baseDir, pattern: body, dirOnly, negated, anchored });
  }
  return rules;
}

function matchesGitignoreRule(rel: string, isDir: boolean, rule: IgnoreRule): boolean {
  const sub = rule.baseDir
    ? rel.startsWith(`${rule.baseDir}/`)
      ? rel.slice(rule.baseDir.length + 1)
      : null
    : rel;
  if (sub === null) return false;
  if (rule.dirOnly && !isDir) {
    const glob = rule.anchored
      ? `${rule.pattern}/**`
      : `{${rule.pattern}/**,**/${rule.pattern}/**}`;
    return micromatch.isMatch(sub, glob, { dot: true });
  }
  const glob = rule.anchored ? rule.pattern : `{${rule.pattern},**/${rule.pattern}}`;
  return micromatch.isMatch(sub, glob, { dot: true });
}

function isGitignored(rel: string, isDir: boolean, rules: IgnoreRule[]): boolean {
  let ignored = false;
  for (const rule of rules) {
    if (matchesGitignoreRule(rel, isDir, rule)) ignored = !rule.negated;
  }
  return ignored;
}

function readMonographIgnore(repoPath: string): {
  ignorePatterns: string[];
  negationPatterns: string[];
} {
  const ignorePatterns: string[] = [];
  const negationPatterns: string[] = [];
  const ignoreFilePath = join(repoPath, '.monographignore');
  if (!existsSync(ignoreFilePath)) return { ignorePatterns, negationPatterns };
  try {
    const raw = readFileSync(ignoreFilePath, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      if (trimmed.startsWith('!')) negationPatterns.push(trimmed.slice(1));
      else ignorePatterns.push(trimmed);
    }
  } catch {
    /* unreadable ignore file */
  }
  return { ignorePatterns, negationPatterns };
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
 * Walk `repoPath` directly without spawning `git status` and build a per-directory
 * Merkle tree. Unchanged files matching stored mtime+size reuse their stored hash.
 */
export function buildMerkleTree(
  repoPath: string,
  options: MerkleWalkOptions = {},
  stored?: MerkleTree | null,
): MerkleTree {
  const { codeOnly = false, ignore = [], includeToolAssets = false, forceHashPaths } = options;
  const ignoreDirs = new Set([...DEFAULT_IGNORE, ...ignore]);
  if (includeToolAssets) ignoreDirs.delete('.pi');

  const { ignorePatterns, negationPatterns } = readMonographIgnore(repoPath);
  const dirIgnoreGlobs = ignorePatterns.map((p) => (p.endsWith('/') ? `${p}**` : p));
  const isRescued = (rel: string) =>
    negationPatterns.length > 0 && micromatch.isMatch(rel, negationPatterns, { dot: true });

  const files = new Map<string, MerkleFileEntry>();
  const rootRules = parseGitignoreFile(join(repoPath, '.gitignore'), '');

  function walk(dir: string, relDir: string, rules: IgnoreRule[]): void {
    let dirents: import('node:fs').Dirent[];
    try {
      dirents = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }

    const activeRules =
      relDir === '' ? rules : [...rules, ...parseGitignoreFile(join(dir, '.gitignore'), relDir)];

    for (const dirent of dirents) {
      const entry = dirent.name;
      if (ignoreDirs.has(entry) || entry.startsWith('._') || dirent.isSymbolicLink()) continue;

      const fullPath = join(dir, entry);
      let stat: ReturnType<typeof lstatSync>;
      try {
        stat = lstatSync(fullPath);
      } catch {
        continue;
      }

      const rel = relDir ? `${relDir}/${entry}` : entry;
      if (stat.isDirectory()) {
        if (isGitignored(rel, true, activeRules) && negationPatterns.length === 0) continue;
        walk(fullPath, rel, activeRules);
        continue;
      }

      if (isGitignored(rel, false, activeRules) && !isRescued(rel)) continue;

      if (ignorePatterns.length > 0) {
        const isIgnored =
          micromatch.isMatch(rel, ignorePatterns, { dot: true }) ||
          micromatch.isMatch(rel, dirIgnoreGlobs, { dot: true });
        if (isIgnored && !isRescued(rel)) continue;
      }

      if (GENERATED_PATTERNS.some((r) => r.test(entry))) continue;

      const ext = extname(rel).toLowerCase();
      if (BINARY_EXTENSIONS.has(ext) || isSensitiveFile(rel)) continue;
      if (codeOnly && !isSupportedExtension(ext)) continue;

      const prev = stored?.files.get(rel);
      const canReuse =
        prev !== undefined &&
        prev.mtimeMs === stat.mtimeMs &&
        prev.size === stat.size &&
        !forceHashPaths?.has(rel);

      const hash = canReuse ? prev.hash : hashFileContent(fullPath);
      if (hash === null) continue;

      files.set(rel, {
        path: rel,
        parentDir: relDir,
        hash,
        mtimeMs: stat.mtimeMs,
        size: stat.size,
      });
    }
  }

  walk(repoPath, '', rootRules);
  return finalizeTree(files);
}

/**
 * Build a MerkleTree from an explicit list of scanned absolute file paths
 * so the persisted tree matches `scanPhase` exactly.
 */
export function buildMerkleTreeFromFiles(
  repoPath: string,
  absFilePaths: string[],
  stored?: MerkleTree | null,
): MerkleTree {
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
    const hash =
      prev && prev.mtimeMs === stat.mtimeMs && prev.size === stat.size
        ? prev.hash
        : hashFileContent(absPath);
    if (hash === null) continue;
    files.set(rel, {
      path: rel,
      parentDir: parentOf(rel),
      hash,
      mtimeMs: stat.mtimeMs,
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
