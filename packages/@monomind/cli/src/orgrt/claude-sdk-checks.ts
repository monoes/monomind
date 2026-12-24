// packages/@monomind/cli/src/orgrt/claude-sdk-checks.ts
/**
 * Pure version, filename and ownership/permission checks for Claude Code
 * binary discovery (split from claude-sdk.ts).
 */
import type { Stats } from 'node:fs';
import { basename, dirname, isAbsolute, relative, sep } from 'node:path';

/** The Claude Code version bundled with the pinned SDK (its manifest.json);
 *  claude-sdk.test.ts checks it against the installed SDK. */
export const SDK_BUNDLED_CLAUDE_VERSION = '2.1.332';

export interface ClaudeTrustProbe {
  platform: NodeJS.Platform;
  /** This process's uid; undefined where there is none (Windows). */
  uid: number | undefined;
  /** Real paths roles can write whatever the ownership: $HOME, temp dirs,
   *  the cwd. */
  roleWritableRoots: string[];
  stat: (p: string) => Stats;
}

const VERSION_LINE = /^(\d+)\.(\d+)\.(\d+) \(Claude Code\)/;

/** Whether `claude --version` output names a Claude Code the pinned SDK can
 *  drive: same major as the bundled one, and that version or newer. */
export function compatibleClaudeVersion(output: string): { ok: boolean; version?: string } {
  const m = VERSION_LINE.exec(output.trim());
  if (!m) return { ok: false };
  const have = m.slice(1, 4).map(Number);
  const need = SDK_BUNDLED_CLAUDE_VERSION.split('.').map(Number);
  const version = have.join('.');
  if (have[0] !== need[0]) return { ok: false, version };
  for (let i = 1; i < 3; i++) if (have[i] !== need[i]) return { ok: have[i] > need[i], version };
  return { ok: true, version };
}

/** A Claude Code file name: `claude`, `claude.exe`, or the native
 *  installer's `versions/<x.y.z>`. */
export function looksLikeClaude(real: string): boolean {
  const name = basename(real);
  if (name === 'claude' || name === 'claude.exe') return true;
  return basename(dirname(real)) === 'versions' && /^\d+\.\d+\.\d+$/.test(name);
}

const groupOrOtherWritable = (st: Stats): boolean => (Number(st.mode) & 0o022) !== 0;

const within = (p: string, root: string): boolean => {
  const rel = relative(root, p);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
};

/** Why the binary at `real` is not a system install, or undefined. */
export function notSystemInstalled(real: string, probe: ClaudeTrustProbe): string | undefined {
  if (probe.uid === undefined) return 'file ownership cannot be checked on this platform';
  if (probe.uid === 0)
    return 'running as root: ownership cannot separate a system install from a role-writable one';
  const root = probe.roleWritableRoots.find((r) => within(real, r));
  if (root) return `${real} is under ${root}, which org roles can write`;
  for (let cur = real; ; cur = dirname(cur)) {
    const st = probe.stat(cur);
    if (st.uid !== 0)
      return `${cur} is owned by uid ${st.uid}, not root, so org roles may write it`;
    if (groupOrOtherWritable(st)) return `${cur} is writable by group or others`;
    if (dirname(cur) === cur) return undefined;
  }
}

/** Why an operator-chosen binary is refused, or undefined. On Windows there
 *  is no uid, and the ACLs are not checked. */
export function badExplicitBinary(real: string, probe: ClaudeTrustProbe): string | undefined {
  const st = probe.stat(real);
  if (probe.uid !== undefined && st.uid !== probe.uid && st.uid !== 0)
    return `${real} is owned by uid ${st.uid}, not by this user or root`;
  if (probe.platform !== 'win32' && groupOrOtherWritable(st))
    return `${real} is writable by group or others`;
  return undefined;
}

/** Why an automatically discovered user-installed binary (host-side model
 *  listing only) is refused, or undefined. Stricter than `badExplicitBinary`:
 *  refuses unknown uid / root, refuses binaries inside temp dirs or cwd (even
 *  when cwd is under $HOME), and checks every ancestor directory up to `/`. */
export function badUserInstalledBinary(
  real: string,
  probe: ClaudeTrustProbe & { home: string; realpath?: (p: string) => string },
): string | undefined {
  if (probe.uid === undefined) return 'file ownership cannot be checked on this platform';
  if (probe.uid === 0) return 'running as root: automatic binary discovery is disabled';
  let realHome = probe.home;
  try {
    if (probe.realpath) realHome = probe.realpath(probe.home);
  } catch {
    /* fall back to probe.home */
  }
  const untrustedRoot = probe.roleWritableRoots.find((r) => r !== realHome && within(real, r));
  if (untrustedRoot) return `${real} is under ${untrustedRoot}, which is not trusted for discovery`;
  for (let cur = real; ; cur = dirname(cur)) {
    const st = probe.stat(cur);
    if (st.uid !== probe.uid && st.uid !== 0)
      return `${cur} is owned by uid ${st.uid}, not by this user or root`;
    if (groupOrOtherWritable(st)) return `${cur} is writable by group or others`;
    if (dirname(cur) === cur) return undefined;
  }
}
