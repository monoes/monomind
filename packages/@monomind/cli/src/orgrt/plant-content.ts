// packages/@monomind/cli/src/orgrt/plant-content.ts
/**
 * What the planted-path watch (planted-paths.ts) knows by CONTENT: the one
 * git ignore file it accepts, the `.mcp.json` files the operator approved
 * (pinned to their content), and what it has already reported. Every record
 * lives in the operator dir, which no role can read or write.
 */
import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { withFileLockSync } from '../knowledge/document-lock.js';
import { buildMonoesMcpEntry } from '../mcp/monoes-mcp-entry.mjs';
import {
  MCP_FLOATING_PIN,
  MCP_NPM_ENV,
  MCP_SCOPED_PACKAGE,
  mcpServerEntry,
} from '../platform-adapters/renderers/mcp.js';
import { xdgDirs } from './operator-toolchain-paths.js';
import { orgProjectId } from './org-signature.js';

/** Larger than this is not hashed, so it is reported every time. */
const MAX_HASHED = 8 * 1024 * 1024;

/** The bytes of `path` if it is itself a regular file (never through a
 *  symlink) of at most `max` bytes, and with `oneName` no other hard link,
 *  through which it could be changed from elsewhere. Checked on the open
 *  descriptor, so what is read is what was checked. */
function readRegular(path: string, max = MAX_HASHED, oneName = false): Buffer | undefined {
  let fd: number | undefined;
  try {
    if (!lstatSync(path).isFile()) return undefined;
    fd = openSync(
      path,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
    const st = fstatSync(fd);
    const ok = st.isFile() && st.size <= max && !(oneName && st.nlink > 1);
    return ok ? readFileSync(fd) : undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');

/** The hash an approval pins: of a plain file that has no other name. */
export function fileHash(path: string): string | undefined {
  const data = readRegular(path, MAX_HASHED, true);
  return data && sha256(data);
}

/** A hash of a file, a symlink's target or a whole directory; undefined when
 *  any part of it cannot be hashed. */
export function contentHash(path: string): string | undefined {
  try {
    const st = lstatSync(path);
    if (st.isSymbolicLink()) return sha256(`link\0${readlinkSync(path)}`);
    if (st.isFile()) {
      // Tagged like the others, so no file's bytes pass for a link or folder.
      const data = readRegular(path);
      return data && sha256(Buffer.concat([Buffer.from('file\0'), data]));
    }
    if (!st.isDirectory()) return undefined;
    const entries = readdirSync(path)
      .sort()
      .map((name) => [name, contentHash(join(path, name))]);
    return entries.some(([, hash]) => !hash)
      ? undefined
      : sha256(`dir\0${JSON.stringify(entries)}`);
  } catch {
    return undefined;
  }
}

/** The line Claude Code writes into git's global ignore file. */
const CLAUDE_IGNORE = '**/.claude/.cc-writes/';

/** Is nothing on the way to `<config>/git/ignore` a link? From the real home
 *  down; for a config folder outside it, from that folder down. */
function linkFree(config: string, home: string): boolean {
  const realHome = realpathSync.native(home);
  const inHome = [home, realHome]
    .map((h) => relative(h, config))
    .find((r) => r !== '..' && !r.startsWith(`..${sep}`) && !isAbsolute(r));
  let at = inHome === undefined ? dirname(config) : realHome;
  const parts = inHome === undefined ? [basename(config)] : inHome.split(sep).filter(Boolean);
  return [...parts, 'git', 'ignore'].every((part) => {
    at = join(at, part);
    return !lstatSync(at).isSymbolicLink();
  });
}

/** Is `path` the git config folder holding nothing but Claude Code's ignore
 *  line? Exact content, no link on the way, one regular file with one name.
 *  It stays on the watch: any later difference is flagged. */
export function isClaudeGitIgnore(path: string, home: string, env: NodeJS.ProcessEnv): boolean {
  const configs = [join(home, '.config'), xdgDirs(home, env).config];
  const config = configs.find((c) => path === join(c, 'git'));
  if (!config) return false;
  try {
    if (!linkFree(config, home) || !lstatSync(path).isDirectory()) return false;
    const entries = readdirSync(path);
    if (entries.length !== 1 || entries[0] !== 'ignore') return false;
  } catch {
    return false;
  }
  const bytes = readRegular(join(path, 'ignore'), CLAUDE_IGNORE.length + 1, true);
  const text = bytes?.toString('utf8');
  return text === CLAUDE_IGNORE || text === `${CLAUDE_IGNORE}\n`;
}

/** A record's well-formed entries: anything else in the file counts as absent. */
function readRecord<T>(path: string, is: (v: unknown) => v is T): Record<string, T> {
  try {
    const data: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (!data || typeof data !== 'object' || Array.isArray(data)) return {};
    return Object.fromEntries(Object.entries(data).filter((e): e is [string, T] => is(e[1])));
  } catch {
    return {};
  }
}

/** Writes are milliseconds, so a lock this old was left behind. */
const LOCK = { staleMs: 2_000, waitMs: 5_000 };

/** Read, change and write a record with no other writer in between. */
function updateRecord<T>(
  path: string,
  is: (v: unknown) => v is T,
  change: (record: Record<string, T>) => void,
): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  withFileLockSync(
    `${path}.lock`,
    () => {
      const record = readRecord(path, is);
      change(record);
      const tmp = `${path}.${process.pid}.tmp`;
      writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
      renameSync(tmp, path);
    },
    LOCK,
  );
}

const isHash = (v: unknown): v is string => typeof v === 'string';
const isCount = (v: unknown): v is number => Number.isInteger(v) && (v as number) > 0;

const approvedPath = (operatorDir: string) => join(operatorDir, 'approved-mcp.json');

/** A `.mcp.json` is approved by content, not by name. */
export const isMcpJson = (path: string): boolean => basename(path) === '.mcp.json';

const MAX_GENERATED_MCP = 64 * 1024;
const SEMVER_PIN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const SCOPED_PACKAGE_PREFIX = `--package=${MCP_SCOPED_PACKAGE}@`;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/** Exact semver pin (or `latest`) carried by a generated `monomind` MCP entry. */
function generatedMcpPin(entry: unknown): string | undefined {
  if (!isPlainObject(entry) || !Array.isArray(entry.args)) return undefined;
  for (const arg of entry.args) {
    if (typeof arg !== 'string') return undefined;
    if (arg === 'monomind@latest') return MCP_FLOATING_PIN;
    if (arg.startsWith(SCOPED_PACKAGE_PREFIX)) {
      const pin = arg.slice(SCOPED_PACKAGE_PREFIX.length);
      return SEMVER_PIN.test(pin) ? pin : undefined;
    }
  }
  return undefined;
}

/** Is `path` a regular file with one name whose JSON is exactly what
 *  `monomind init` generates (only `mcpServers`, only `monomind` plus an
 *  optional tokenless `monoes` entry, with no extra server, arg, env or key)? */
export function isGeneratedMcpJson(
  path: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const bytes = readRegular(path, MAX_GENERATED_MCP, true);
  if (!bytes) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString('utf8'));
  } catch {
    return false;
  }
  if (!isPlainObject(parsed)) return false;
  const topKeys = Object.keys(parsed);
  if (topKeys.length !== 1 || topKeys[0] !== 'mcpServers') return false;
  const servers = parsed.mcpServers;
  if (!isPlainObject(servers)) return false;
  const names = Object.keys(servers);
  if (!names.includes('monomind') || names.some((k) => k !== 'monomind' && k !== 'monoes')) {
    return false;
  }
  const pin = generatedMcpPin(servers.monomind);
  if (!pin) return false;
  if (!isDeepStrictEqual(servers.monomind, mcpServerEntry('claude', MCP_NPM_ENV, platform, pin))) {
    return false;
  }
  if (
    names.includes('monoes') &&
    !isDeepStrictEqual(servers.monoes, buildMonoesMcpEntry(undefined, platform))
  ) {
    return false;
  }
  return true;
}

/** `path` with its folder resolved as the filesystem does (`..` after a link,
 *  letter case, `/tmp`). A final link stays the link, never its target. */
export function realPathOf(path: string): string {
  try {
    const at = join(realpathSync.native(dirname(path)), basename(path));
    try {
      return lstatSync(at).isSymbolicLink() ? at : realpathSync.native(at);
    } catch {
      return at;
    }
  } catch {
    return path;
  }
}

/** Trust the file at `path` as long as it has this content. */
export function approveContent(operatorDir: string, path: string, hash: string): void {
  updateRecord(approvedPath(operatorDir), isHash, (record) => {
    record[realPathOf(path)] = hash;
  });
}

export function isApprovedContent(path: string, operatorDir: string): boolean {
  // Looked up and hashed at the same real path.
  const real = realPathOf(path);
  const hash = readRecord(approvedPath(operatorDir), isHash)[real];
  return !!hash && hash === fileHash(real);
}

export interface Sighting {
  /** `<path>\0<content hash>`; absent when it cannot be told apart. */
  key?: string;
  /** How often this was reported or counted before. */
  seen: number;
}

const reportsPath = (root: string, operatorDir: string) =>
  join(operatorDir, 'plant-reports', `${orgProjectId(root)}.json`);

/** Whether `path` with the content now at `copy` was reported before. */
export function sighting(
  root: string,
  operatorDir: string,
  path: string,
  copy: string | undefined,
): Sighting {
  const hash = copy && contentHash(copy);
  if (!hash) return { seen: 0 };
  const key = `${path}\0${hash}`;
  return { key, seen: readRecord(reportsPath(root, operatorDir), isCount)[key] ?? 0 };
}

/** Best effort: an uncounted sighting is only reported again. */
export function countSightings(root: string, operatorDir: string, keys: string[]): void {
  try {
    updateRecord(reportsPath(root, operatorDir), isCount, (record) => {
      for (const key of keys) record[key] = (record[key] ?? 0) + 1;
    });
  } catch (err) {
    console.warn(`[orgrt] planted-path report not counted: ${(err as Error).message}`);
  }
}
