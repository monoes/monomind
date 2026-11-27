// packages/@monomind/cli/__tests__/orgrt/authority-mask-login-paths.test.ts
/**
 * What the operator's login, session manager and shell load is read-only to a
 * role (login-loaded-paths.ts). Everything is a temp HOME; no unit is loaded,
 * enabled or started.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { bubblewrapRuns } from '../../src/__tests__/bwrap-probe.js';
import { mkdtempSync } from '../../src/__tests__/tmp-track.js';
import { authorityMaskArgs, maskedCommand } from '../../src/orgrt/authority-mask.js';
import { loginLoadedPaths } from '../../src/orgrt/login-loaded-paths.js';
import {
  ensureOperatorProtectedPaths,
  isOperatorProtected,
  operatorProtectedPaths,
} from '../../src/orgrt/operator-protected-paths.js';
import { plantCandidates } from '../../src/orgrt/planted-paths.js';

const scratch = (p: string) => realpathSync(mkdtempSync(join(tmpdir(), p)));

/** The directories created before a role starts. */
const MADE = [
  '.config/systemd',
  '.config/autostart',
  '.config/environment.d',
  '.local/share/systemd',
  '.local/share/dbus-1/services',
  '.local/bin',
];
/** Files the operator has, which a role must not change. */
const OPERATOR_FILES = [
  '.bash_logout',
  '.zlogout',
  '.xprofile',
  '.xinitrc',
  '.pam_environment',
  '.tmux.conf',
  '.config/tmux/tmux.conf',
  '.config/uwsm/env',
  '.config/hypr/hyprland.conf',
  '.config/plasma-workspace/env/a.sh',
];

function world() {
  const home = scratch('llp-h-');
  const root = scratch('llp-r-');
  const env = { TMPDIR: scratch('llp-t-') } as NodeJS.ProcessEnv;
  return { home, root, env };
}

const write = (path: string, text: string) => {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, text);
};

describe('login-loaded paths', () => {
  it('creates the missing directories before a role starts, on Linux', () => {
    const w = world();
    ensureOperatorProtectedPaths({ home: w.home, env: w.env, platform: 'linux' });
    for (const d of MADE) expect(existsSync(join(w.home, d)), d).toBe(true);
  });

  it('protects them, and what does not exist yet is on the watch', () => {
    const w = world();
    const paths = operatorProtectedPaths({ home: w.home, env: w.env, orgRoot: w.root });
    for (const p of [...MADE, '.xprofile', '.tmux.conf', '.config/autostart'])
      expect(
        paths.some((q) => join(w.home, p) === q || join(w.home, p).startsWith(`${q}/`)),
        p,
      ).toBe(true);
    const watched = plantCandidates({ home: w.home, env: w.env, orgRoot: w.root, cwd: w.root });
    expect(watched).toContain(join(w.home, '.xprofile'));
  });

  it('follows XDG_CONFIG_HOME, XDG_DATA_HOME, ZDOTDIR and the named shell and git files', () => {
    const w = world();
    const other = join(w.home, 'cfg');
    const env = {
      XDG_CONFIG_HOME: other,
      XDG_DATA_HOME: join(w.home, 'data'),
      ZDOTDIR: join(w.home, 'zsh'),
      BASH_ENV: join(w.home, 'bash-env'),
      GIT_CONFIG_GLOBAL: join(w.home, 'gitconfig-global'),
    };
    const paths = loginLoadedPaths(w.home, env);
    for (const p of [
      join(other, 'systemd'),
      join(other, 'autostart'),
      join(other, 'git'),
      join(w.home, '.config', 'systemd'),
      join(w.home, 'data', 'systemd'),
      join(w.home, 'zsh', '.zshrc'),
      env.BASH_ENV,
      env.GIT_CONFIG_GLOBAL,
    ])
      expect(paths).toContain(p);
  });

  it('never names a device or a file outside the home from the environment', () => {
    const paths = loginLoadedPaths(world().home, {
      GIT_CONFIG_GLOBAL: '/dev/null',
      BASH_ENV: '/dev/null',
      ZDOTDIR: '/',
    });
    expect(paths.filter((p) => p === '/dev/null' || p === '/.zshrc')).toEqual([]);
  });

  it('leaves a project inside one of them writable, and honours a signed allowWrite', () => {
    const w = world();
    const project = join(w.home, '.config', 'hypr');
    mkdirSync(project, { recursive: true });
    const own = operatorProtectedPaths({ home: w.home, env: w.env, orgRoot: project });
    expect(own).not.toContain(project);
    const unit = join(w.home, '.config', 'systemd', 'user', 'a.service');
    const ctx = { home: w.home, env: w.env, orgRoot: w.root };
    expect(isOperatorProtected(unit, ctx, (p) => p)).toBeDefined();
    expect(
      isOperatorProtected(unit, { ...ctx, allowWrite: [join(w.home, '.config', 'systemd')] }, (p) => p),
    ).toBeUndefined();
  });
});

// reason: these cases run the real bubblewrap, which only Linux hosts with it installed have (#798)
describe.skipIf(!bubblewrapRuns('authority mask login paths'))('login-loaded paths (real bwrap)', () => {
  it('refuses writes there, keeps other config writable, and pins the way to them', () => {
    const w = world();
    for (const f of OPERATOR_FILES) write(join(w.home, f), 'ORIGINAL');
    ensureOperatorProtectedPaths({ home: w.home, env: w.env, orgRoot: w.root, platform: 'linux' });
    const mask = authorityMaskArgs({
      home: w.home,
      env: w.env,
      roots: [w.root],
      orgRoot: w.root,
      cwd: w.root,
      platform: 'linux',
      sharedTmp: scratch('llp-s-'),
    });
    const planted = MADE.map((d) => join(d, 'user', 'planted'));
    const script = [
      ...[...OPERATOR_FILES, ...planted].map(
        (f) => `(mkdir -p "$(dirname ${join(w.home, f)})" && echo planted > ${join(w.home, f)}) 2>/dev/null`,
      ),
      `mv ${w.home}/.config ${w.home}/.config-aside 2>/dev/null`,
      `mkdir -p ${w.home}/.config/other ${w.home}/.local/share/other`,
      `echo ok > ${w.home}/.config/other/a && echo ok > ${w.home}/.local/share/other/a && echo legit-ok`,
    ].join('\n');
    const [cmd, argv] = maskedCommand(mask, 'bash', ['-c', script]);
    const r = spawnSync(cmd, argv, { encoding: 'utf8', timeout: 20_000 });
    expect(r.stdout).toMatch(/legit-ok/);
    for (const f of OPERATOR_FILES)
      expect(readFileSync(join(w.home, f), 'utf8'), f).toBe('ORIGINAL');
    for (const f of planted) expect(existsSync(join(w.home, f)), f).toBe(false);
    expect(existsSync(join(w.home, '.config-aside'))).toBe(false);
  });
});
