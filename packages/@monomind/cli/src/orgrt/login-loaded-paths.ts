// packages/@monomind/cli/src/orgrt/login-loaded-paths.ts
/**
 * What the operator's login, session manager, window manager and shell load on
 * their own: systemd user units, autostart entries, session environment and
 * startup files. operator-protected-paths.ts adds them to its list, so they
 * are protected like the rest of it (file tools, SDK sandbox, authority mask,
 * planted-path watch).
 *
 * An OS sandbox can only protect a path that exists: the directories in
 * LOGIN_DIRS are created before a role starts; a missing file stays on the
 * planted-path watch (an empty one would change what a shell reads).
 */
import { mkdirSync, statSync } from 'node:fs';
import { isAbsolute, join, resolve, sep } from 'node:path';
import { xdgDirs } from './operator-toolchain-paths.js';

/** Under $HOME: shell and session startup files beyond HOME_DENY_WRITE. */
const HOME_FILES = [
  '.bash_logout',
  '.zlogout',
  '.xprofile',
  '.xinitrc',
  '.xsession',
  '.xsessionrc',
  '.pam_environment',
  '.tmux.conf',
];
/** Under the config dir. */
const CONFIG = [
  'systemd',
  'autostart',
  'autostart-scripts',
  'environment.d',
  'plasma-workspace',
  'uwsm',
  'tmux',
  'git',
  'hypr',
  'sway',
  'i3',
  'niri',
  'river',
  'labwc',
];
/** Under the data dir: user units and D-Bus activation. */
const DATA = ['systemd', 'dbus-1/services'];
const ZSH_FILES = ['.zshenv', '.zprofile', '.zshrc', '.zlogin', '.zlogout'];

/** Under $HOME, and under the XDG dirs where they differ: created empty
 *  before a role starts. Each means what its absence meant. */
const LOGIN_DIRS = {
  config: ['systemd', 'autostart', 'environment.d'],
  data: ['systemd', 'dbus-1/services'],
};

const under = (root: string, p: string): boolean => p.startsWith(root + sep);

/** The config and data dirs: the defaults (the session manager need not share
 *  the daemon's environment) and what XDG names. */
function baseDirs(home: string, env: NodeJS.ProcessEnv) {
  const x = xdgDirs(home, env);
  return {
    config: [...new Set([join(home, '.config'), x.config])],
    data: [...new Set([join(home, '.local', 'share'), x.data])],
  };
}

const isDir = (p: string): boolean => {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
};

export function loginLoadedPaths(home: string, env: NodeJS.ProcessEnv): string[] {
  const base = baseDirs(home, env);
  // A file the environment names counts only inside the home, never a device.
  const named = [env.BASH_ENV, env.GIT_CONFIG_GLOBAL].filter(
    (p): p is string => !!p && isAbsolute(p) && under(home, resolve(p)) && !isDir(p),
  );
  const zdot = env.ZDOTDIR && isAbsolute(env.ZDOTDIR) ? resolve(env.ZDOTDIR) : undefined;
  return [
    ...new Set([
      ...HOME_FILES.map((f) => join(home, f)),
      ...base.config.flatMap((d) => CONFIG.map((e) => join(d, e))),
      ...base.data.flatMap((d) => DATA.map((e) => join(d, e))),
      ...(zdot && under(home, zdot) ? ZSH_FILES.map((f) => join(zdot, f)) : []),
      ...named.map((p) => resolve(p)),
    ]),
  ];
}

/** Create the directories of LOGIN_DIRS and ~/.local/bin (first on many
 *  PATHs) that are missing, under $HOME only. */
export function ensureLoginDirs(home: string, env: NodeJS.ProcessEnv): void {
  const base = baseDirs(home, env);
  const dirs = [
    ...base.config.flatMap((d) => LOGIN_DIRS.config.map((e) => join(d, e))),
    ...base.data.flatMap((d) => LOGIN_DIRS.data.map((e) => join(d, e))),
    join(home, '.local', 'bin'),
  ];
  for (const d of dirs) {
    if (!under(home, d)) continue;
    try {
      mkdirSync(d, { recursive: true });
    } catch {
      /* unwritable: nothing can plant it either */
    }
  }
}
