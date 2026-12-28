// packages/@monomind/cli/src/orgrt/app-bundle-access.ts
/**
 * macOS app-bundle-safe write-access check.
 *
 * Calling `accessSync(p, W_OK)` on a path inside a `.app` bundle on darwin
 * triggers a synchronous OS permission prompt that blocks the process until
 * answered. For paths with a `.app` component (lexically or after resolving
 * symlinks) on darwin, writability is decided from `stat` metadata instead,
 * erring on "writable" whenever uncertain so protected-path checks stay on the
 * safe side. All other paths and platforms use `accessSync(p, W_OK)` as before.
 */
import { accessSync, constants, lstatSync, type Stats, statSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { realPath } from './policy-paths.js';

/** BSD `UF_IMMUTABLE | SF_IMMUTABLE` flags if exposed on a stat object. */
const IMMUTABLE_FLAGS = 0x00020002;

export interface WriteAccessProbe {
  platform?: NodeJS.Platform;
  accessSync?: (p: string, mode?: number) => void;
  statSync?: (p: string) => Pick<Stats, 'uid' | 'gid' | 'mode'> & { flags?: number };
  lstatSync?: (p: string) => Pick<Stats, 'uid' | 'gid' | 'mode'>;
  realPath?: (p: string) => string;
  uid?: number | undefined;
  gid?: number | undefined;
  groups?: number[] | undefined;
}

/** Outermost path component ending in `.app` (case-insensitive), if any. */
export function appBundleRoot(p: string): string | undefined {
  let found: string | undefined;
  for (let cur = p; dirname(cur) !== cur; cur = dirname(cur)) {
    if (basename(cur).toLowerCase().endsWith('.app')) found = cur;
  }
  return found;
}

/** True when `p` or its resolved target has a component ending in `.app`. */
export function isAppBundlePath(p: string, resolveReal: (x: string) => string = realPath): boolean {
  return appBundleRoot(p) !== undefined || appBundleRoot(resolveReal(p)) !== undefined;
}

/** Decide writability from `stat` metadata without calling `access(W_OK)`. */
export function canWriteFromStat(p: string, probe?: WriteAccessProbe): boolean {
  let st: Pick<Stats, 'uid' | 'gid' | 'mode'> & { flags?: number };
  try {
    st = (probe?.statSync ?? statSync)(p);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP') return false;
    try {
      (probe?.lstatSync ?? lstatSync)(p);
    } catch (le) {
      const lcode = (le as NodeJS.ErrnoException)?.code;
      if (lcode === 'ENOENT' || lcode === 'ENOTDIR') return false;
    }
    return true;
  }
  const flags = (st as { flags?: unknown }).flags;
  if (typeof flags === 'number' && (flags & IMMUTABLE_FLAGS) !== 0) return false;
  const uid = probe && 'uid' in probe ? probe.uid : (process.geteuid?.() ?? process.getuid?.());
  if (uid === undefined || uid === 0) return true;
  const mode = Number(st.mode);
  if (Number.isNaN(mode)) return true;
  if (st.uid === uid) return (mode & 0o200) !== 0;
  const gid = probe && 'gid' in probe ? probe.gid : (process.getegid?.() ?? process.getgid?.());
  const groups = probe && 'groups' in probe ? probe.groups : process.getgroups?.();
  if (st.gid === gid || (groups?.includes(st.gid) ?? false)) return (mode & 0o020) !== 0;
  if (groups === undefined && (mode & 0o020) !== 0) return true;
  return (mode & 0o002) !== 0;
}

/** Write-access check that never invokes `accessSync(..., W_OK)` inside a `.app` bundle on darwin. */
export function canWritePath(p: string, probe?: WriteAccessProbe): boolean {
  if ((probe?.platform ?? process.platform) === 'darwin' && isAppBundlePath(p, probe?.realPath))
    return canWriteFromStat(p, probe);
  try {
    (probe?.accessSync ?? accessSync)(p, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}
