// packages/@monomind/cli/src/orgrt/agy-home.ts
/**
 * Dedicated `agy_home` credential staging for Antigravity (`agy`) org roles.
 *
 * In sections orgs, `antigravity` roles run with a private HOME
 * (`<orgDir>/runner/<role>/rt-antigravity`) so transcripts and native copies
 * stay isolated per role. Moving HOME hides `agy`'s OAuth token file
 * (`~/.gemini/antigravity-cli/antigravity-oauth-token-unified`) and config
 * under `~/.gemini`, and on Linux the bubblewrap authority mask intentionally
 * masks D-Bus (`DBUS_SESSION_BUS_ADDRESS` and `$XDG_RUNTIME_DIR` in
 * `host-ipc-mask.ts`), so desktop keyring auth is also unavailable.
 *
 * This module implements an opt-in, safe alternative: an operator points
 * `adapter_config.agy_home`, `run_config.agy_home`, or `MONOMIND_AGY_HOME`
 * at a dedicated agy home directory (e.g. `~/.monomind/auth/antigravity`).
 * At role start, only the explicit allowlist of token/config files is COPIED
 * (mode 0600, never symlinked, never the whole `.gemini` tree, never the
 * macOS keychain) into the role's private HOME. Paths equal to the real HOME,
 * the real `~/.gemini`, or inside the repository / working directory are
 * refused.
 */
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { isAbsolute, join, resolve, sep } from 'node:path';

export const AGY_HOME_ENV = 'MONOMIND_AGY_HOME';

/**
 * Explicit allowlist of auth and minimal config files copied from a dedicated
 * `agy_home` into a role's private HOME (`rt-antigravity`). Never copies the
 * whole `.gemini` tree (no transcripts, brain/, cache, hooks, plugins, or
 * session history) and never reads the macOS keychain.
 */
export const AGY_HOME_AUTH_FILES = [
  '.gemini/antigravity-cli/antigravity-oauth-token-unified',
  '.gemini/antigravity-cli/settings.json',
  '.gemini/settings.json',
] as const;

export const AGY_OAUTH_TOKEN_FILE = AGY_HOME_AUTH_FILES[0];

export interface ResolveAgyHomeInput {
  role?: { adapter_config?: { agy_home?: string } };
  def?: { run_config?: { agy_home?: string } };
  env?: NodeJS.ProcessEnv;
}

export interface StageAgyHomeArgs {
  /** Configured dedicated agy_home path (from adapter_config, run_config, or MONOMIND_AGY_HOME). */
  agyHome: string;
  /** Role's private HOME directory (e.g. <orgDir>/runner/<role>/rt-antigravity). */
  roleHome: string;
  /** Operator's real HOME directory (for refusing real HOME and expanding leading ~/). */
  realHome: string;
  /** Repository / org root (for refusing paths inside the repo). */
  repoRoot?: string;
  /** Role working directory (also refused if different from repoRoot, e.g. worktree). */
  cwd?: string;
}

export interface StageAgyHomeResult {
  /** Resolved real path of the dedicated agy_home. */
  agyHome: string;
  /** Relative paths (from AGY_HOME_AUTH_FILES) copied into roleHome with mode 0600. */
  copied: string[];
  /** Relative paths (from AGY_HOME_AUTH_FILES) not present in agyHome. */
  missing: string[];
}

/**
 * Resolve the configured dedicated `agy_home`, if any.
 * Precedence: role `adapter_config.agy_home` > org `run_config.agy_home` > `MONOMIND_AGY_HOME`.
 * Default: `undefined` (none).
 */
export function resolveAgyHome(input: ResolveAgyHomeInput): string | undefined {
  const candidates = [
    input.role?.adapter_config?.agy_home,
    input.def?.run_config?.agy_home,
    input.env?.[AGY_HOME_ENV],
  ];
  for (const raw of candidates) {
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    if (trimmed) return trimmed;
  }
  return undefined;
}

// `.native` returns the on-disk spelling, so a differently-cased path on a
// case-insensitive volume cannot slip past the comparisons below.
function safeRealpath(p: string): string {
  try {
    return realpathSync.native(p);
  } catch {
    return resolve(p);
  }
}

function isSameOrInside(candidate: string, parent: string): boolean {
  if (candidate === parent) return true;
  const prefix = parent.endsWith(sep) ? parent : parent + sep;
  return candidate.startsWith(prefix);
}

function expandLeadingTilde(p: string, realHome: string): string {
  if (p === '~') return realHome;
  if (p.startsWith('~/') || p.startsWith(`~${sep}`)) {
    return join(realHome, p.slice(2));
  }
  return p;
}

/**
 * Validate a dedicated `agy_home` path and return its resolved real path.
 * Refuses relative paths, non-directories, the real HOME (or an ancestor of it),
 * the real `~/.gemini` directory, and any path inside the repository or cwd.
 */
export function validateAgyHome(args: {
  agyHome: string;
  realHome: string;
  repoRoot?: string;
  cwd?: string;
}): string {
  const raw = args.agyHome.trim();
  if (!raw) throw new Error('agy_home must be a non-empty path');

  const realUserHome = safeRealpath(args.realHome);
  const expanded = expandLeadingTilde(raw, realUserHome);
  if (!isAbsolute(expanded)) {
    throw new Error(`agy_home must be an absolute path (got "${raw}")`);
  }

  let st: ReturnType<typeof statSync>;
  try {
    st = statSync(expanded);
  } catch {
    throw new Error(`agy_home does not exist or is not a directory: "${expanded}"`);
  }
  if (!st.isDirectory()) {
    throw new Error(`agy_home does not exist or is not a directory: "${expanded}"`);
  }

  const realAgy = realpathSync.native(expanded);

  if (realAgy === realUserHome) {
    throw new Error(
      'agy_home must be a dedicated directory, not the real HOME (create e.g. ~/.monomind/auth/antigravity and log in with HOME=~/.monomind/auth/antigravity agy)',
    );
  }
  if (isSameOrInside(realUserHome, realAgy)) {
    throw new Error('agy_home cannot be an ancestor of the real HOME');
  }

  const realGemini = safeRealpath(join(realUserHome, '.gemini'));
  if (isSameOrInside(realAgy, realGemini)) {
    throw new Error('agy_home cannot be or sit inside the real ~/.gemini directory');
  }

  if (args.repoRoot) {
    const realRepo = safeRealpath(args.repoRoot);
    if (isSameOrInside(realAgy, realRepo)) {
      throw new Error('agy_home cannot be inside the repository');
    }
  }
  if (args.cwd) {
    const realCwd = safeRealpath(args.cwd);
    if (isSameOrInside(realAgy, realCwd)) {
      throw new Error('agy_home cannot be inside the working directory');
    }
  }

  return realAgy;
}

/**
 * Refuse `dir` unless it is a real directory. The role can write its own HOME
 * and this copy runs unmasked in the host, so a planted symlink would send the
 * credentials (and an overwrite) anywhere the operator can write.
 */
function assertRoleDir(dir: string): void {
  if (!lstatSync(dir).isDirectory()) {
    throw new Error(
      `agy_home: refusing to write through "${dir}" in the role HOME (not a directory)`,
    );
  }
}

/** Create (if needed) and check each directory from `roleHome` down to `rel`'s parent. */
function ensureRoleParent(roleHome: string, rel: string): void {
  let dir = roleHome;
  for (const part of rel.split('/').slice(0, -1)) {
    dir = join(dir, part);
    try {
      mkdirSync(dir, { mode: 0o700 });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
    assertRoleDir(dir);
  }
}

/**
 * Copy allowlisted `agy` token and minimal config files from a validated
 * dedicated `agy_home` into `roleHome` with mode `0600`.
 * Never symlinks, never copies the whole `.gemini` directory, never touches
 * the macOS keychain, and never writes into the real HOME.
 */
export function stageAgyHomeAuth(args: StageAgyHomeArgs): StageAgyHomeResult {
  const realAgy = validateAgyHome({
    agyHome: args.agyHome,
    realHome: args.realHome,
    repoRoot: args.repoRoot,
    cwd: args.cwd,
  });

  const realUserHome = safeRealpath(args.realHome);
  const realRoleHome = safeRealpath(args.roleHome);
  if (realRoleHome === realUserHome) {
    throw new Error('agy_home: refusing to write credentials into the real HOME');
  }

  mkdirSync(args.roleHome, { recursive: true, mode: 0o700 });
  assertRoleDir(args.roleHome);

  const copied: string[] = [];
  const missing: string[] = [];

  for (const rel of AGY_HOME_AUTH_FILES) {
    const src = join(realAgy, rel);
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(src);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        missing.push(rel);
        continue;
      }
      throw err;
    }

    if (st.isSymbolicLink()) {
      throw new Error(
        `agy_home: refusing symlink "${rel}" — token and config files must be regular files, never symlinks`,
      );
    }
    if (!st.isFile()) {
      throw new Error(`agy_home: refusing non-regular file "${rel}"`);
    }

    const realSrc = realpathSync.native(src);
    if (!isSameOrInside(realSrc, realAgy)) {
      throw new Error(`agy_home: refusing "${rel}" because its real path escapes agy_home`);
    }

    ensureRoleParent(args.roleHome, rel);
    const dest = join(args.roleHome, rel);
    // Remove whatever is there (a symlink or hard link would be written through)
    // and create the file anew: 'wx' refuses to follow one planted in between.
    try {
      unlinkSync(dest);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }

    const contents = readFileSync(src);
    writeFileSync(dest, contents, { mode: 0o600, flag: 'wx' });
    chmodSync(dest, 0o600);
    copied.push(rel);
  }

  return { agyHome: realAgy, copied, missing };
}

/**
 * Format an audit log line for `stageAgyHomeAuth` results.
 * Logs ONLY filenames and source directory — never prints file contents.
 */
export function formatAgyHomeAudit(result: StageAgyHomeResult): string {
  if (result.copied.length === 0) {
    return `agy_home: no token/config files found in ${result.agyHome} (expected ${AGY_OAUTH_TOKEN_FILE})`;
  }
  const base = `agy_home: copied ${result.copied.length} file(s) (${result.copied.join(', ')}) into role HOME (mode 0600)`;
  if (!result.copied.includes(AGY_OAUTH_TOKEN_FILE)) {
    return `${base} — warning: ${AGY_OAUTH_TOKEN_FILE} was not found in agy_home`;
  }
  return base;
}
