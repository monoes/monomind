// packages/@monomind/cli/src/orgrt/host-ipc-mask.ts
/**
 * The Linux authority mask's rules about other programs on the host
 * (authority-mask.ts has the file rules). A masked role shares the host's
 * filesystem, so a socket there reaches the program behind it, which runs
 * outside the mask. Hidden from every masked role:
 *   - the user's runtime dir and the daemon sockets (file-roots.ts);
 *   - in the shared temp dirs: the directories of terminal multiplexers,
 *     editor and coding-agent servers, ssh agents, browsers and the X server
 *     (TMP_DIRS), and the editor and bus sockets directly in them;
 *   - the sockets the daemon's environment names (SOCKET_VARS);
 *   - sockets under the home dirs of ssh, gpg and container engines;
 *   - system services that let a member of their group, or the user, act on
 *     the host (SYSTEM_SOCKETS);
 *   - the host's terminals and shared memory (a /dev of the role's own).
 * A `push` role keeps the ssh agent the operator configured (SSH_AUTH_SOCK or
 * an `IdentityAgent` in ~/.ssh/config), its push credential.
 *
 * This is a list of places, not a default deny: a socket anywhere else, one
 * created after the role started outside a hidden directory, an abstract
 * socket and a TCP port stay reachable (doc/concepts/org-runtime.md).
 */
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, sep } from 'node:path';
import { DAEMON_SOCKETS, userRuntimeDirs } from './file-roots.js';
import { realPath } from './policy-paths.js';

/** Directories programs make for their sockets directly in a temp dir.
 *  `holds`: hidden only when it has such an entry (the name alone is common). */
const TMP_DIRS: Array<{ name: RegExp; holds?: RegExp }> = [
  { name: /^tmux-\d+$/ },
  { name: /^u?screens$/ },
  { name: /^zellij-\d+$/ },
  { name: /^emacs\d+$/ },
  { name: /^nvim\./ },
  { name: /^cc-daemon-\d+$/ },
  { name: /^cc-socks(-\d+)?$/ },
  { name: /^claude-mcp-browser-bridge-/ },
  { name: /^\.(X11|ICE)-unix$/ },
  { name: /^ssh-/, holds: /^agent\./ },
  {
    name: /^\.?(org\.chromium\.Chromium|com\.google\.Chrome|com\.microsoft\.Edge|com\.brave\.Browser)\./,
    holds: /^SingletonSocket$/,
  },
];
/** Sockets programs make directly in a temp dir. */
const TMP_SOCKETS = /^(vscode-.*\.sock|dbus-.+)$/;

/** Variables of the daemon's environment that name a socket. */
const SOCKET_VARS = [
  'SSH_AUTH_SOCK',
  'GPG_AGENT_INFO',
  'DBUS_SESSION_BUS_ADDRESS',
  'DOCKER_HOST',
  'CONTAINER_HOST',
  'TMUX',
  'NVIM',
  'NVIM_LISTEN_ADDRESS',
  'EMACS_SOCKET_NAME',
  'VSCODE_IPC_HOOK_CLI',
  'VSCODE_GIT_IPC_HANDLE',
  'KITTY_LISTEN_ON',
  'I3SOCK',
  'SWAYSOCK',
  'WAYLAND_DISPLAY',
];
/** Variables that name a directory of sockets. */
const SOCKET_DIR_VARS = ['SCREENDIR', 'ZELLIJ_SOCKET_DIR'];

/** Under $HOME, searched for sockets to a bounded depth. */
const HOME_SOCKET_DIRS = [
  '.ssh',
  '.gnupg',
  '.1password',
  '.docker/run',
  '.docker/desktop',
  '.colima',
  '.rd',
  '.lima',
  '.local/share/containers/podman/machine',
];
const HOME_DEPTH = 3;
/** Under $HOME: ssh-agent's own socket dir (OpenSSH 10.1 and later). */
const SSH_AGENT_DIR = join('.ssh', 'agent');

export const SYSTEM_SOCKETS = [
  '/run/ssh-unix-local',
  '/run/tailscale',
  '/run/libvirt',
  '/run/incus',
  '/var/lib/incus/unix.socket',
  '/var/lib/lxd/unix.socket',
  '/var/snap/lxd/common/lxd/unix.socket',
  '/run/crio',
  '/run/buildkit',
  '/run/k3s',
  '/run/screen',
];

export interface HostIpcContext {
  home: string;
  env: NodeJS.ProcessEnv;
  /** The directories the role works in: one is never emptied, and one inside a
   *  hidden directory is bound back. */
  roots: Array<string | undefined>;
  /** A `push` role: the configured ssh agent stays reachable. */
  sshAgent?: boolean;
  /** Test seams; each defaults to this host. */
  sharedTmp?: string;
  daemonSockets?: string[];
  systemSockets?: string[];
}

const holds = (t: string, d: string) => d === t || d.startsWith(t.endsWith(sep) ? t : t + sep);

const stat = (p: string) => {
  try {
    return statSync(p);
  } catch {
    return undefined;
  }
};
const list = (dir: string): string[] => {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
};
/** A real directory (no symlink another program could point elsewhere) of this
 *  user, or of root. */
const ownDir = (p: string): boolean => {
  try {
    const st = lstatSync(p);
    return st.isDirectory() && (st.uid === 0 || st.uid === process.getuid?.());
  } catch {
    return false;
  }
};

function tmpEntries(dir: string): { dirs: string[]; sockets: string[] } {
  const dirs: string[] = [];
  const sockets: string[] = [];
  for (const name of list(dir)) {
    const p = join(dir, name);
    const rule = TMP_DIRS.find((r) => r.name.test(name));
    if (rule && ownDir(p)) {
      const wanted = rule.holds;
      if (!wanted || list(p).some((e) => wanted.test(e))) dirs.push(p);
    } else if (TMP_SOCKETS.test(name) && stat(p)?.isSocket()) sockets.push(p);
  }
  return { dirs, sockets };
}

function socketsUnder(dir: string, depth: number, out: string[]): void {
  for (const name of list(dir)) {
    const p = join(dir, name);
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(p);
    } catch {
      continue;
    }
    if (st.isSocket()) out.push(p);
    else if (st.isDirectory() && depth > 1) socketsUnder(p, depth - 1, out);
  }
}

/** The absolute path a socket variable names (`unix://`, `unix:path=`, tmux's
 *  `path,pid,session`, gpg's `path:pid:1`). */
function namedPath(value: string): string | undefined {
  const p = value.replace(/^unix:(\/\/|path=)?/, '').split(/[,;:]/)[0];
  return p && isAbsolute(p) ? p : undefined;
}

/** The agent sockets the operator configured for ssh. */
function configuredAgents(ctx: HostIpcContext): string[] {
  let config = '';
  try {
    config = readFileSync(join(ctx.home, '.ssh', 'config'), 'utf8');
  } catch {
    /* no ssh config */
  }
  const identity = [...config.matchAll(/^\s*IdentityAgent[\s=]+"?([^"\n]+)/gim)].map((m) =>
    m[1].trim().replace(/^(~|%d)(?=\/)/, ctx.home),
  );
  return [ctx.env.SSH_AUTH_SOCK, ...identity].filter((p): p is string => !!p && isAbsolute(p));
}

/** What to hide: directories to empty, sockets to cover, and the sockets to
 *  keep. Existing real paths only. */
export function hostIpcPaths(ctx: HostIpcContext): {
  dirs: string[];
  sockets: string[];
  keep: string[];
} {
  const dirs: string[] = [];
  const sockets: string[] = [];
  const add = (p: string) => {
    const st = stat(p);
    if (st) (st.isDirectory() ? dirs : sockets).push(p);
  };
  for (const p of [...(ctx.daemonSockets ?? DAEMON_SOCKETS), ...userRuntimeDirs(ctx.env)]) add(p);
  for (const p of ctx.systemSockets ?? SYSTEM_SOCKETS) add(p);
  const shared = ctx.sharedTmp ?? '/tmp';
  const temps = [shared, ctx.env.TMPDIR || tmpdir(), ctx.env.TMUX_TMPDIR];
  for (const t of new Set(temps.filter((t): t is string => !!t && isAbsolute(t)))) {
    const found = tmpEntries(t);
    dirs.push(...found.dirs);
    sockets.push(...found.sockets);
  }
  for (const v of SOCKET_VARS) {
    const p = namedPath(ctx.env[v] ?? '');
    if (p && stat(p)?.isSocket()) sockets.push(p);
  }
  for (const v of SOCKET_DIR_VARS) {
    const p = ctx.env[v];
    if (!p || !isAbsolute(p) || !ownDir(p)) continue;
    // never the whole shared temp dir, or a directory that holds the home
    const real = realPath(p);
    if (real !== realPath(shared) && !holds(real, realPath(ctx.home))) dirs.push(p);
  }
  const agentDir = join(ctx.home, SSH_AGENT_DIR);
  if (ownDir(agentDir)) dirs.push(agentDir);
  for (const d of HOME_SOCKET_DIRS) socketsUnder(join(ctx.home, d), HOME_DEPTH, sockets);
  if (!ctx.sshAgent) sockets.push(...configuredAgents(ctx).filter((p) => stat(p)?.isSocket()));
  const real = (xs: string[]) => [...new Set(xs.filter((p) => existsSync(p)).map(realPath))];
  const runtime = userRuntimeDirs(ctx.env).map(realPath);
  // The runtime dir is hidden whole, the configured agent included (#854).
  const keep = ctx.sshAgent
    ? real(configuredAgents(ctx)).filter(
        (p) => stat(p)?.isSocket() && !runtime.some((r) => holds(r, p)),
      )
    : [];
  return {
    dirs: real(dirs),
    sockets: real(sockets).filter((p) => !keep.includes(p)),
    keep,
  };
}

/** hostIpcPaths for a sandbox that can only deny a path (the SDK's): never a
 *  directory that holds a work root, and nothing inside `denied`, where it
 *  could not mount. */
export function deniableIpcPaths(ctx: HostIpcContext, denied: string[]): string[] {
  const real = (xs: Array<string | undefined>) =>
    xs.filter((p): p is string => !!p && isAbsolute(p) && existsSync(p)).map(realPath);
  const roots = real(ctx.roots);
  const done = real(denied);
  const open = (p: string) => !done.some((d) => holds(d, p)) && !roots.some((r) => holds(p, r));
  const { dirs, sockets } = hostIpcPaths(ctx);
  const emptied = dirs.filter(open);
  return [...emptied, ...sockets.filter((s) => open(s) && !emptied.some((d) => holds(d, s)))];
}

/** Targets of this module's mounts: a program may remove one at any time. */
const volatile = new Set<string>();

let perms: boolean | undefined;
/** `--perms` (bubblewrap 0.5): tmux and others refuse a socket dir that
 *  anyone else may enter. */
function permsFlag(mode: string): string[] {
  perms ??= !!spawnSync('bwrap', ['--help'], { encoding: 'utf8', timeout: 5000 }).stdout?.includes(
    '--perms',
  );
  return perms ? ['--perms', mode] : [];
}

/** bubblewrap arguments for hostIpcPaths: last in the mask, so no other bind
 *  uncovers them. */
export function hostIpcArgs(ctx: HostIpcContext): string[] {
  const roots = [
    ...new Set(
      ctx.roots.filter((r): r is string => !!r && isAbsolute(r) && existsSync(r)).map(realPath),
    ),
  ];
  const { dirs, sockets, keep } = hostIpcPaths(ctx);
  // A hidden dir that is itself a work root stays as it is.
  const emptied = dirs
    .filter((d) => !roots.includes(d))
    .sort((a, b) => a.length - b.length)
    .filter((d, i, all) => !all.slice(0, i).some((a) => holds(a, d)));
  const within = (p: string) => emptied.some((d) => holds(d, p));
  const out: string[] = [];
  for (const d of emptied) {
    volatile.add(d);
    const mode = /\/\.(X11|ICE)-unix$/.test(d) ? '1777' : '0700';
    out.push(...permsFlag(mode), '--tmpfs', d);
    for (const r of roots) if (holds(d, r)) out.push('--bind', r, r);
  }
  for (const s of sockets) {
    if (within(s)) continue; // gone with its directory
    volatile.add(s);
    out.push('--ro-bind', '/dev/null', s);
  }
  for (const k of keep) if (within(k)) out.push('--bind-try', k, k);
  return out;
}

/** `args` without the mounts of this module whose target is gone: bubblewrap
 *  would fail on one below a dir the user cannot write (/run/…). */
export function liveMaskArgs(args: string[]): string[] {
  const gone = (p: string | undefined) => !!p && volatile.has(p) && !existsSync(p);
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--perms' && args[i + 2] === '--tmpfs' && gone(args[i + 3])) i += 3;
    else if (args[i] === '--tmpfs' && gone(args[i + 1])) i += 1;
    else if (args[i] === '--ro-bind' && args[i + 1] === '/dev/null' && gone(args[i + 2])) i += 2;
    else out.push(args[i]);
  }
  return out;
}

/** Entries of /dev that `--dev` provides itself, and the host's terminals. */
const OWN_DEV =
  /^(console|core|fd|full|mqueue|null|ptmx|pts|random|shm|std(in|out|err)|tty\d*|urandom|vcsa?u?\d*|zero)$/;

/** A /dev of the role's own (its own terminals and shared memory) with the
 *  host's devices bound back. Right after the root bind. */
export function ownDevArgs(roots: Array<string | undefined>, dev = '/dev'): string[] {
  const out = ['--dev', dev];
  for (const name of list(dev)) {
    if (OWN_DEV.test(name)) continue;
    const p = join(dev, name);
    try {
      if (lstatSync(p).isSymbolicLink()) out.push('--symlink', readlinkSync(p), p);
      else out.push('--dev-bind-try', p, p);
    } catch {
      /* gone */
    }
  }
  const shm = join(dev, 'shm');
  for (const r of roots)
    if (r && existsSync(r) && holds(shm, realPath(r))) out.push('--bind', realPath(r), realPath(r));
  return out;
}

/** Create, before a role starts, the socket dirs that a program may make later:
 *  the mask can only empty a directory that exists. Both as the program itself
 *  creates them (owner only). */
export function ensureHostIpcDirs(home: string, env: NodeJS.ProcessEnv): void {
  const uid = process.getuid?.();
  if (process.platform !== 'linux' || uid === undefined) return;
  const dirs = [join(env.TMUX_TMPDIR || '/tmp', `tmux-${uid}`)];
  if (existsSync(join(home, '.ssh'))) dirs.push(join(home, SSH_AGENT_DIR));
  for (const d of dirs) {
    try {
      mkdirSync(d, { mode: 0o700 });
    } catch {
      /* exists, or unwritable: nothing can serve from it either */
    }
  }
}
