/**
 * The project state `monomind status` reports beside the runtime figures: MCP
 * config, code graph freshness, orgs and what waits for the person. It reads
 * files only: no process is started and no model is loaded.
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { projectOrgsDir } from '../orgrt/types.js';
import { monomindDir } from '../utils/setup-dir.mjs';

export interface ProjectState {
  /** The doctor's MCP verdict, without starting the server. */
  mcpConfig: { status: string; message: string };
  codeGraph: {
    /** `current`: built at HEAD; `behind`: HEAD moved since. Uncommitted edits are not seen. */
    state: 'current' | 'behind' | 'unknown' | 'missing';
    builtAt: string | null;
  };
  orgs: { count: number; names: string[] };
  /** `org pending`, less its `.mcp.json` check of git work trees (it needs git). */
  pending: { count: number; byKind: Record<string, number> };
}

const read = (path: string): string | null => {
  try {
    return readFileSync(path, 'utf8').trim();
  } catch {
    return null;
  }
};

/** The commit `root`'s work tree is at, read from the git files; null outside git. */
function headCommit(root: string): string | null {
  let top = resolve(root);
  while (!existsSync(join(top, '.git'))) {
    if (dirname(top) === top) return null;
    top = dirname(top);
  }
  // A linked work tree or submodule has a `.git` file naming its git directory.
  const link = read(join(top, '.git'))?.match(/^gitdir: (.+)$/)?.[1];
  const gitDir = link ? resolve(top, link) : join(top, '.git');
  const head = read(join(gitDir, 'HEAD'));
  const ref = head?.match(/^ref: (.+)$/)?.[1];
  if (!ref) return head;
  const common = resolve(gitDir, read(join(gitDir, 'commondir')) ?? '.');
  return (
    read(join(gitDir, ref)) ??
    read(join(common, ref)) ??
    read(join(common, 'packed-refs'))
      ?.split('\n')
      .find((line) => line.endsWith(` ${ref}`))
      ?.split(' ')[0] ??
    null
  );
}

/** `node:sqlite`, without the warning that it is experimental. */
function sqlite(): typeof import('node:sqlite') {
  const emit = process.emitWarning;
  process.emitWarning = () => {};
  try {
    return createRequire(import.meta.url)('node:sqlite');
  } finally {
    process.emitWarning = emit;
  }
}

function codeGraph(root: string): ProjectState['codeGraph'] {
  const dbPath = join(monomindDir(root), 'monograph.db');
  if (!existsSync(dbPath)) return { state: 'missing', builtAt: null };
  try {
    // An immutable open writes nothing, but misses what is only in the write-ahead log.
    const logged =
      existsSync(`${dbPath}-shm`) &&
      existsSync(`${dbPath}-wal`) &&
      statSync(`${dbPath}-wal`).size > 0;
    const { DatabaseSync } = sqlite();
    const db = new DatabaseSync(logged ? dbPath : `file:${dbPath}?immutable=1`, { readOnly: true });
    try {
      const rows = db.prepare('SELECT key, value FROM index_meta').all() as Array<{
        key: string;
        value: string;
      }>;
      const meta = new Map(rows.map((r) => [r.key, r.value]));
      const built = meta.get('last_commit_hash');
      const head = headCommit(root);
      const state = !built || !head ? 'unknown' : head === built ? 'current' : 'behind';
      const at = meta.get('indexed_at');
      return { state, builtAt: at && !Number.isNaN(Date.parse(at)) ? at : null };
    } finally {
      db.close();
    }
  } catch {
    return { state: 'unknown', builtAt: null };
  }
}

export async function getProjectState(cwd: string): Promise<ProjectState> {
  const { checkMcpServers } = await import('./doctor-project-checks.js');
  const { listOrgConfigFiles } = await import('./org-control.js');
  const { collectPending } = await import('./org-observe-pending.js');

  const mcp = await checkMcpServers({ cwd });
  const dir = projectOrgsDir(cwd);
  const names = existsSync(dir) ? listOrgConfigFiles(dir).map((f) => f.replace(/\.json$/, '')) : [];
  const byKind: Record<string, number> = {};
  const items = collectPending(cwd, { git: false });
  for (const item of items) byKind[item.kind] = (byKind[item.kind] ?? 0) + 1;

  return {
    mcpConfig: { status: mcp.status, message: mcp.message },
    codeGraph: codeGraph(cwd),
    orgs: { count: names.length, names },
    pending: { count: items.length, byKind },
  };
}
