// packages/@monomind/cli/src/orgrt/file-roots.ts
/**
 * Single source of truth for what an in-process file tool (Read/Write/Edit/
 * Glob/Grep) may touch, shared between the OS-level Bash sandbox
 * (role-sandbox.ts) and the in-process PolicyEngine (policy.ts) so the two
 * boundaries cannot drift apart the way they did before #303: the sandbox
 * already made `$TMPDIR`, the org root and `policy.sandbox.allowWrite`
 * writable for Bash while the file tools stayed confined to `cwd` alone —
 * so a role could create a scratch file with Bash but not Read or Edit it.
 *
 * `$HOME` is deliberately NOT a file-tool root, even though the Bash sandbox
 * makes it writable (`role-sandbox.ts`'s `filesystem.allowWrite`): Bash needs
 * a writable `$HOME` for package-manager caches and installs; the file tools
 * do not, and every reproduction of the underlying issue happened under
 * `$TMPDIR`. Adding `$HOME` here would make the operator's entire home
 * directory — every other checkout, every note, everything outside the
 * HOME_DENY_* lists below — readable and editable by an autonomous role.
 * That is a far larger widening than the issue needed. If a future item
 * wants it, it needs its own justification; this module must not grow it
 * silently.
 */

import { readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { depsRoot } from '../utils/optional-deps.js';
import { monomindDir } from '../utils/setup-dir.mjs';
import { normalizeSegment, type SegmentFold } from './policy-paths.js';

/** Files under $HOME that would undo the guard (git/shell/Claude config) —
 *  writable $HOME must not include them. Moved verbatim from
 *  role-sandbox.ts so the Bash sandbox and the file tools share one list. */
export const HOME_DENY_WRITE = [
  '.gitconfig',
  '.config/git',
  '.ssh',
  '.config/gh',
  '.bashrc',
  '.bash_profile',
  '.bash_login',
  '.profile',
  '.zshrc',
  '.zprofile',
  '.zshenv',
  '.zlogin',
  '.claude',
  '.claude.json',
  // #518 review (B1): code monomind installs on first use and loads in its
  // unsandboxed daemons (utils/optional-deps.ts), and the npm config that
  // install reads. $MONOMIND_HOME/deps is added where the list is applied.
  '.monomind/deps',
  // Names the program the operator's safety hooks run (init/node-resolve.ts).
  '.monomind/node-path',
  '.npmrc',
  '.config/npm',
];
/** Credential stores sandboxed commands (and the file tools) may not read. */
export const HOME_DENY_READ = [
  '.ssh',
  '.git-credentials',
  '.config/git/credentials',
  '.config/gh',
  '.netrc',
  // The org daemons' operator credentials (broker.ts's defaultOperatorDir()):
  // they authorize approvals, gates and answers, so a role that can read one
  // can approve its own gates.
  '.monomind/orgrt-operator',
  // The dashboard's human-auth secret (its login link and session cookie
  // derive from it; see authority-mask.ts).
  '.monomind/dashboard-auth',
];

/** The dashboard's bearer credential, written into a project's `.monomind/`
 *  as `dashboard-token` (or `dashboard-token-<port>` for a secondary server).
 *  The dashboard resolves approvals, gates and answers with the operator
 *  credential, so its token carries the same human authority. */
const DASHBOARD_CREDENTIAL = /^dashboard-token(-\d+)?$/;

export function isDashboardCredential(p: string, fold: SegmentFold = 'exact'): boolean {
  const name = basename(p);
  // #496: `Dashboard-Token` is the same file where the filesystem folds case.
  return DASHBOARD_CREDENTIAL.test(
    fold === 'exact' ? name : normalizeSegment(name, process.platform, fold),
  );
}

/** Existing dashboard credential files in each root's `.monomind/` — the
 *  concrete paths the OS sandbox masks (it cannot mask a pattern). */
export function dashboardCredentialPaths(roots: Array<string | undefined>): string[] {
  const out: string[] = [];
  for (const root of uniq(roots)) {
    const dir = monomindDir(root);
    try {
      for (const e of readdirSync(dir)) if (DASHBOARD_CREDENTIAL.test(e)) out.push(join(dir, e));
    } catch {
      /* no .monomind here — nothing to mask */
    }
  }
  return out;
}

/** The operator-credential dir when MONOMIND_ORGRT_OPERATOR_DIR moves it off
 *  the HOME_DENY_READ default. broker.ts uses a relative value as-is, i.e.
 *  against the daemon's cwd, so it resolves the same way here. */
export function operatorDirOverride(env: NodeJS.ProcessEnv): string | undefined {
  const dir = env.MONOMIND_ORGRT_OPERATOR_DIR;
  return dir ? resolve(dir) : undefined;
}

/** Sockets and runtime dirs a role must not reach. The XDG runtime dir is the
 *  important one: it carries the session D-Bus, and through it the login
 *  keyring — `gh auth token` returns the operator's GitHub token from there,
 *  which is a push credential (verified inside the real sandbox). It is denied
 *  whether or not unix sockets are allowed, because it holds credential files
 *  too, and the SDK's own default deny of /run/user does not survive passing
 *  our own `filesystem` block. */
export const DAEMON_SOCKETS = [
  '/run/dbus',
  '/run/docker.sock',
  '/var/run/docker.sock',
  '/run/podman/podman.sock',
  '/run/containerd/containerd.sock',
];

/** $XDG_RUNTIME_DIR, or the conventional /run/user/<uid> when it is unset. */
export function runtimeDir(env: NodeJS.ProcessEnv): string | undefined {
  if (env.XDG_RUNTIME_DIR && isAbsolute(env.XDG_RUNTIME_DIR)) return env.XDG_RUNTIME_DIR;
  const uid = process.getuid?.();
  return uid === undefined ? undefined : `/run/user/${uid}`;
}

/** The runtime dir the environment names and the conventional one, which the
 *  user's programs use whatever XDG_RUNTIME_DIR the daemon was given. */
export function userRuntimeDirs(env: NodeJS.ProcessEnv): string[] {
  const uid = process.getuid?.();
  return uniq([runtimeDir(env), uid === undefined ? undefined : `/run/user/${uid}`]);
}

const uniq = (xs: Array<string | undefined>): string[] => [
  ...new Set(xs.filter((x): x is string => !!x)),
];

/** Roots the in-process file tools (Read/Write/Edit/Glob/Grep) may touch,
 *  beyond the role's own cwd (#303): the process temp dir, the org root, and
 *  any operator-granted `policy.sandbox.allowWrite` entries — the same
 *  extras the Bash sandbox already treats as writable. Deliberately excludes
 *  `$HOME` — see the module doc comment. Absolute-only (a relative entry
 *  can't be a root) and de-duplicated. */
export function fileToolRoots(
  ctx: { cwd: string; orgRoot?: string; env?: NodeJS.ProcessEnv },
  cfg?: { allowWrite?: string[] },
): string[] {
  const env = ctx.env ?? process.env;
  const tmp = env.TMPDIR || env.TMP || env.TEMP || tmpdir();
  return uniq([ctx.cwd, ctx.orgRoot, tmp, ...(cfg?.allowWrite ?? [])]).filter((p) => isAbsolute(p));
}

/** Paths denied inside ANY root — credentials, guard-undoing config, sockets,
 *  and the XDG runtime dir — regardless of which root admitted the path.
 *  #303's deny pass runs after root matching, not instead of it: today these
 *  are unreachable purely by accident (they sit outside `cwd`), and that
 *  accident vanishes the moment another root admits them — e.g. an operator
 *  setting `policy.sandbox.allowWrite: [$HOME]`. */
export function fileToolDenied(home: string, env: NodeJS.ProcessEnv): string[] {
  return uniq([
    ...HOME_DENY_READ.map((p) => join(home, p)),
    ...HOME_DENY_WRITE.map((p) => join(home, p)),
    depsRoot(env, home),
    ...DAEMON_SOCKETS,
    ...userRuntimeDirs(env),
    operatorDirOverride(env),
  ]);
}
