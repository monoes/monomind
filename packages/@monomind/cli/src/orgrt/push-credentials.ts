// packages/@monomind/cli/src/orgrt/push-credentials.ts
/**
 * #854: will a confined `push` role have a credential on Linux?
 *
 * A push role gets no git guard and no SDK sandbox, but it runs inside the
 * authority mask, which empties the user runtime dir: the session D-Bus and
 * with it the keyring (where `gh auth login` stores its token by default), and
 * any agent socket there. The org start asks this module whether something that
 * works inside the mask is configured, and warns with the fix when not. It never
 * blocks a start and never widens the mask.
 *
 * Presence checks only: no token is retained or printed, no remote URL is
 * printed (it can carry a password), and a credential helper this module does
 * not know is assumed to work. Whether a credential is still valid, and whether
 * a key needs a passphrase, is not checked.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, sep } from 'node:path';
import { isUnattendedRun, resolveRoleAccess } from './access-grant.js';
import { authorityMaskAvailability } from './authority-mask.js';
import { runtimeDir } from './file-roots.js';
import { realPath } from './policy-paths.js';
import { effectiveRoleRuntime } from './runner-specs.js';
import { isSessionlessRole } from './sessionless-roles.js';
import type { OrgDef } from './types.js';

/** Test seams; each defaults to this host. */
export interface PushCredentialHost {
  env?: NodeJS.ProcessEnv;
  home?: string;
  platform?: NodeJS.Platform;
  mask?: { available: boolean; reason?: string };
  /** The system's ssh_config drop-in dir. */
  sshConfigDir?: string;
  /** The uid the roles run as. */
  uid?: number;
}

interface Ctx {
  root: string;
  env: NodeJS.ProcessEnv;
  home: string;
  sshConfigDir: string;
  uid: number | undefined;
}

const KEYRING_HELPER = /libsecret|gnome-keyring|secretservice|kwallet/;
const GH_HELPER = /\bgh['"]?\s+auth\s+git-credential/;
const SSH_KEYS = ['id_ed25519', 'id_ecdsa', 'id_rsa', 'id_ed25519_sk', 'id_ecdsa_sk', 'id_dsa'];

/** The roles that push from inside the mask: not sessionless, not in-process
 *  (vercel), not running with full access. */
function confinedPushRoles(def: OrgDef): string[] {
  return def.roles
    .filter((role) => {
      if (isSessionlessRole(role) || role.policy?.git !== 'push') return false;
      const runtimeId = effectiveRoleRuntime(role.runtime, def.runtime, role.provider?.kind);
      if (runtimeId === 'vercel') return false;
      const opts = { unattended: isUnattendedRun(def), runtimeId };
      return resolveRoleAccess(def, role, opts).access !== 'full';
    })
    .map((role) => role.id);
}

function read(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
}

const hasContent = (path: string): boolean => {
  try {
    return statSync(path).size > 0;
  } catch {
    return false;
  }
};

/** Whether the mask empties the place `path` is in. */
function hidden(ctx: Ctx, path: string): boolean {
  const run = runtimeDir(ctx.env);
  return !!run && realPath(path).startsWith(realPath(run) + sep);
}

const expandHome = (ctx: Ctx, p: string) => p.replace(/^~(?=\/|$)/, ctx.home);

function git(ctx: Ctx, args: string[]): string {
  try {
    return execFileSync('git', args, {
      cwd: ctx.root,
      env: ctx.env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 10_000,
    }).trim();
  } catch {
    return ''; // unset key, or not a repository
  }
}

/** Where gh keeps its login: in hosts.yml, or (a host without a token) in the keyring. */
function ghLogin(ctx: Ctx): 'file' | 'keyring' | 'none' {
  const config = ctx.env.XDG_CONFIG_HOME || join(ctx.home, '.config');
  const hosts = join(ctx.env.GH_CONFIG_DIR || join(config, 'gh'), 'hosts.yml');
  const text = hidden(ctx, hosts) ? undefined : read(hosts);
  if (!text) return 'none';
  if (/^\s+oauth_token:[ \t]*["']?[^\s"'#]/m.test(text)) return 'file';
  return /^[\w-]+(\.[\w-]+)+:/m.test(text) ? 'keyring' : 'none';
}

/** The remote `git push` uses by default. */
function pushRemote(ctx: Ctx): { name: string; url: string } | undefined {
  const names = git(ctx, ['remote']).split('\n').filter(Boolean);
  const name =
    git(ctx, ['config', '--get', 'remote.pushDefault']) ||
    (names.includes('origin') ? 'origin' : names[0]);
  if (!name) return undefined;
  const url = git(ctx, ['remote', 'get-url', '--push', name]);
  return url ? { name, url } : undefined;
}

const transport = (url: string): 'https' | 'ssh' | undefined => {
  if (/^https?:\/\//i.test(url)) return 'https';
  if (/^(git\+)?ssh:\/\//i.test(url)) return 'ssh';
  // scp-like `user@host:path`: a colon before any slash
  return !url.includes('://') && /^[^/]+:/.test(url) ? 'ssh' : undefined;
};

/** The credential helpers git would ask for `url`, in order; an empty one resets. */
function credentialHelpers(ctx: Ctx, url: URL): string[] {
  const out = git(ctx, ['config', '-z', '--get-regexp', '^credential\\.(.*\\.)?helper$']);
  let helpers: string[] = [];
  for (const entry of out.split('\0').filter(Boolean)) {
    const [key, ...value] = entry.split('\n');
    const scope = key.slice('credential.'.length, -'.helper'.length);
    if (scope) {
      const s = URL.canParse(scope) ? new URL(scope) : undefined;
      if (s?.protocol !== url.protocol || s.host !== url.host) continue;
    }
    const helper = value.join('\n').trim();
    helpers = helper ? [...helpers, helper] : [];
  }
  return helpers;
}

function helperWorks(ctx: Ctx, helper: string, ghCredential: boolean): boolean {
  if (GH_HELPER.test(helper)) return ghCredential;
  if (KEYRING_HELPER.test(helper)) return false;
  const [command, ...args] = helper.split(/\s+/);
  if (/(^|\/|credential-)manager(-core)?$/.test(command)) {
    const store =
      ctx.env.GCM_CREDENTIAL_STORE || git(ctx, ['config', '--get', 'credential.credentialStore']);
    return store === 'plaintext' || store === 'cache';
  }
  if (!/(^|credential-)store$/.test(command)) return true; // unknown: assumed to work
  const named = /--file[= ]+(\S+)/.exec(args.join(' '))?.[1];
  const config = ctx.env.XDG_CONFIG_HOME || join(ctx.home, '.config');
  const files = named
    ? [expandHome(ctx, named)]
    : [join(ctx.home, '.git-credentials'), join(config, 'git', 'credentials')];
  return files.some(hasContent);
}

function httpsCredential(ctx: Ctx, remote: string, ghCredential: boolean): boolean {
  if (!URL.canParse(remote)) return true;
  const url = new URL(remote);
  return (
    !!url.password ||
    // --name-only: the header's value is a credential and is not needed
    !!git(ctx, ['config', '--name-only', '--get-regexp', '^http\\.(.*\\.)?extraheader$']) ||
    hasContent(join(ctx.home, '.netrc')) ||
    credentialHelpers(ctx, url).some((h) => helperWorks(ctx, h, ghCredential))
  );
}

function sshCredential(ctx: Ctx): boolean {
  const usableSocket = (p: string | undefined) =>
    !!p && isAbsolute(p) && existsSync(p) && !hidden(ctx, p);
  if (usableSocket(ctx.env.SSH_AUTH_SOCK)) return true;
  if (SSH_KEYS.some((k) => hasContent(join(ctx.home, '.ssh', k)))) return true;
  const config = read(join(ctx.home, '.ssh', 'config')) ?? '';
  if (/^\s*IdentityFile[\s=]/im.test(config)) return true;
  const agent = /^\s*IdentityAgent[\s=]+"?([^"\n]+)/im.exec(config)?.[1]?.trim();
  return !!agent && usableSocket(expandHome(ctx, agent));
}

/** Inside the mask every file of another user, root included, looks owned by
 *  nobody, and ssh refuses to start on such an included config file. `-F`
 *  skips the system config. */
function sshRefusesSystemConfig(ctx: Ctx): boolean {
  const command = ctx.env.GIT_SSH_COMMAND || git(ctx, ['config', '--get', 'core.sshCommand']);
  if (/\s-F\s*\S/.test(command)) return false;
  try {
    return readdirSync(ctx.sshConfigDir).some(
      (f) => f.endsWith('.conf') && statSync(join(ctx.sshConfigDir, f)).uid !== ctx.uid,
    );
  } catch {
    return false;
  }
}

const TOKEN_FIX =
  'export GH_TOKEN in the shell that starts the org (`export GH_TOKEN="$(gh auth token)"`)';

function findings(ctx: Ctx): { problems: string[]; fixes: string[] } {
  const problems: string[] = [];
  const fixes = new Set<string>();
  const fromEnv = !!(ctx.env.GH_TOKEN || ctx.env.GITHUB_TOKEN);
  const login = ghLogin(ctx);
  const ghCredential = fromEnv || login === 'file';
  const remote = pushRemote(ctx);
  const kind = remote && transport(remote.url);
  if (!ghCredential && login === 'keyring') {
    problems.push('the gh login is stored in the keyring, so gh has no credential there');
    fixes.add(TOKEN_FIX);
  } else if (!ghCredential && !remote) {
    problems.push('no GH_TOKEN, GITHUB_TOKEN or file-based gh login is available');
    fixes.add(TOKEN_FIX);
  }
  if (remote && kind === 'https' && !httpsCredential(ctx, remote.url, ghCredential)) {
    problems.push(`git push to ${remote.name} (HTTPS) has no credential that works there`);
    if (!ghCredential) fixes.add(TOKEN_FIX);
    fixes.add('make git use gh for it (`gh auth setup-git`)');
  }
  if (remote && kind === 'ssh') {
    if (!sshCredential(ctx)) {
      problems.push(
        `git push to ${remote.name} (SSH) has no key file and no reachable agent socket (one under the runtime dir is hidden)`,
      );
      fixes.add(
        'start ssh-agent on a socket outside the runtime dir (`ssh-agent -a <path>`, `ssh-add`) and export its SSH_AUTH_SOCK, or switch the remote to HTTPS',
      );
    }
    if (sshRefusesSystemConfig(ctx)) {
      problems.push(
        `ssh refuses the files in ${ctx.sshConfigDir} inside the mask ("Bad owner or permissions")`,
      );
      const file = existsSync(join(ctx.home, '.ssh', 'config')) ? '~/.ssh/config' : '/dev/null';
      fixes.add(`export GIT_SSH_COMMAND="ssh -F ${file}"`);
    }
  }
  return { problems, fixes: [...fixes] };
}

/** The start warning for `def` run from `root`, or undefined when there is none. */
export function pushCredentialWarning(
  def: OrgDef,
  root: string,
  host: PushCredentialHost = {},
): string | undefined {
  const platform = host.platform ?? process.platform;
  if (platform !== 'linux') return undefined;
  const roles = confinedPushRoles(def);
  if (!roles.length || !(host.mask ?? authorityMaskAvailability(platform)).available)
    return undefined;
  const { problems, fixes } = findings({
    root,
    env: host.env ?? process.env,
    home: host.home ?? homedir(),
    sshConfigDir: host.sshConfigDir ?? '/etc/ssh/ssh_config.d',
    uid: host.uid ?? process.getuid?.(),
  });
  if (!problems.length) return undefined;
  return `push-level role(s) ${roles.join(', ')} run inside the Linux authority mask, which hides the user runtime dir (keyring, session D-Bus, agent sockets): ${problems.join('; ')}. Fix: stop the org, ${fixes.join('; ')}, and start it again. Logging in to the keyring again does not help. See "Push credentials under the Linux mask" in doc/concepts/org-runtime.md.`;
}
