/**
 * Project stores left behind by a rename or a move, and moving one back.
 *
 * A store's directory name is a hash of its project's path, and `origin.json`
 * in it records that path. Finding candidates only reads; `relinkStore` runs
 * only on request, renames directories and never deletes or merges a store.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { readMetadataLog } from '../knowledge/document-metadata-log.js';
import { projectStore } from './memory-bridge-paths.js';
import { inspectStore } from './memory-store-health.js';

/** Marks a store `relinkStore` moved out of the way. */
const SET_ASIDE = '.replaced-';

export interface StoreCandidate {
  /** The store's directory under the projects dir. */
  dir: string;
  /** The project directory it was last used from. */
  origin: string;
  /** Why it may be this project's. `alias`: another path to this directory.
   *  `documents`: documents indexed here were recorded under that path, which
   *  is gone. `name`: that path is gone and had this directory's name.
   *  `gone`: only that the path is gone. */
  match: 'alias' | 'documents' | 'name' | 'gone';
  /** Last write to its database, epoch ms. */
  updatedAt: number;
}

const database = (storeDir: string) => path.join(storeDir, 'lancedb', 'memory.db');

function realPath(p: string): string | null {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
}

function originOf(storeDir: string): string | null {
  try {
    const raw = fs.readFileSync(path.join(storeDir, 'origin.json'), 'utf-8');
    const { path: origin } = JSON.parse(raw) as { path?: unknown };
    return typeof origin === 'string' && origin ? origin : null;
  } catch {
    return null;
  }
}

/** Other stores with a database that may belong to the project at `root`:
 *  likeliest first, then newest first. */
export function findRelinkCandidates(root?: string): {
  currentDir: string;
  candidates: StoreCandidate[];
} {
  const current = projectStore(root);
  const parent = path.dirname(current.dir);
  const here = realPath(current.root) ?? current.root;
  const recorded = readMetadataLog(current.root).map((m) => m.filePath);
  let names: string[] = [];
  try {
    names = fs.readdirSync(parent);
  } catch {
    /* no projects dir yet */
  }

  const candidates: StoreCandidate[] = [];
  for (const name of names) {
    const dir = path.join(parent, name);
    if (dir === current.dir || name.includes(SET_ASIDE)) continue;
    const origin = originOf(dir);
    if (!origin) continue;
    const target = realPath(origin);
    if (target !== null && target !== here) continue; // another live project
    let updatedAt: number;
    try {
      updatedAt = fs.statSync(database(dir)).mtimeMs;
    } catch {
      continue;
    }
    const match =
      target !== null
        ? 'alias'
        : recorded.some((file) => file.startsWith(`${origin}${path.sep}`))
          ? 'documents'
          : path.basename(origin) === path.basename(current.root)
            ? 'name'
            : 'gone';
    candidates.push({ dir, origin, match, updatedAt });
  }
  const rank = { alias: 0, documents: 1, name: 2, gone: 3 };
  candidates.sort((a, b) => rank[a.match] - rank[b.match] || b.updatedAt - a.updatedAt);
  return { currentDir: current.dir, candidates };
}

export interface RelinkResult {
  from: string;
  to: string;
  /** Where the store this project had before was moved. */
  setAside?: string;
}

/**
 * Make the store in `fromDir` this project's store by renaming its directory.
 * A store the project already has is renamed aside first: always when it is
 * empty, only with `force` when it holds anything.
 */
export function relinkStore(fromDir: string, options: { force?: boolean } = {}): RelinkResult {
  const current = projectStore();
  const from = path.resolve(fromDir);
  const to = current.dir;
  const origin = originOf(from);
  if (path.dirname(from) !== path.dirname(to) || !origin) {
    throw new Error(`${from} is not a project store under ${path.dirname(to)}`);
  }
  if (from === to) throw new Error(`${from} is already this project's store`);
  const target = realPath(origin);
  if (target !== null && target !== (realPath(current.root) ?? current.root)) {
    throw new Error(`${from} belongs to ${origin}, which still exists`);
  }
  if (!fs.existsSync(database(from))) throw new Error(`${from} holds no memory database`);

  let setAside: string | undefined;
  if (fs.existsSync(to)) {
    const held = inspectStore(database(to));
    const empty = held.state === 'absent' || (held.state === 'ok' && held.entries === 0);
    if (!empty && !options.force) {
      const what = held.state === 'ok' ? `${held.entries} entries` : `a database (${held.reason})`;
      throw new Error(
        `this project's store ${to} already holds ${what}; stores are not merged. ` +
          'Pass --force to set it aside (it is kept) and use the other one',
      );
    }
    setAside = `${to}${SET_ASIDE}${new Date().toISOString().replace(/[:.]/g, '-')}`;
    fs.renameSync(to, setAside);
  }
  try {
    fs.renameSync(from, to);
  } catch (error) {
    if (setAside) fs.renameSync(setAside, to);
    throw error;
  }
  fs.writeFileSync(
    path.join(to, 'origin.json'),
    `${JSON.stringify({ path: current.root, relinkedFrom: origin, updatedAt: new Date().toISOString() })}\n`,
    'utf-8',
  );
  return { from, to, ...(setAside ? { setAside } : {}) };
}
