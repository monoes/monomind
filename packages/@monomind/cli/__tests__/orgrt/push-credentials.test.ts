// packages/@monomind/cli/__tests__/orgrt/push-credentials.test.ts
// #854: a push-level role confined by the Linux authority mask cannot reach the
// keyring or an agent socket in the user runtime dir. The org start warns, with
// the fix, when no credential that works there is configured. Only presence is
// checked: no warning ever carries a token or a remote URL.
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { bubblewrapRuns } from '../../src/__tests__/bwrap-probe.js';
import { mkdtempSync } from '../../src/__tests__/tmp-track.js';
import { OrgDaemon } from '../../src/orgrt/daemon.js';
import { type PushCredentialHost, pushCredentialWarning } from '../../src/orgrt/push-credentials.js';
import { OrgDefSchema } from '../../src/orgrt/types.js';

/** A made-up value that must never show up in a warning. */
const MARKER = ['not', 'a', 'real', 'credential'].join('-');
const HTTPS = 'https://github.com/acme/app.git';
const SSH = 'git@github.com:acme/app.git';
const GH_HELPER = '!/usr/bin/gh auth git-credential';

const scratch = (p: string) => mkdtempSync(join(tmpdir(), p));

const rawOrg = (publisher: Record<string, unknown> = {}) => ({
  name: 'rel',
  goal: 'ship',
  roles: [
    { id: 'boss', type: 'boss', reports_to: null },
    { id: 'publisher', reports_to: 'boss', policy: { git: 'push' }, ...publisher },
  ],
});
const org = (publisher?: Record<string, unknown>) => OrgDefSchema.parse(rawOrg(publisher));

/** A fake HOME and runtime dir, and a repository whose origin is `url`. */
function world(url: string | undefined = HTTPS) {
  const home = scratch('pc-home-');
  const root = scratch('pc-root-');
  const run = scratch('pc-run-');
  const sshDir = scratch('pc-sshd-');
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: home,
    XDG_RUNTIME_DIR: run,
    XDG_CONFIG_HOME: join(home, '.config'),
    GIT_CONFIG_NOSYSTEM: '1',
  };
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, env, stdio: 'pipe' });
  git('init', '-q');
  if (url) git('remote', 'add', 'origin', url);
  const write = (rel: string, body: string) => {
    mkdirSync(join(home, rel, '..'), { recursive: true });
    writeFileSync(join(home, rel), body);
  };
  const helper = (...values: string[]) => {
    for (const v of values) git('config', '--add', 'credential.helper', v);
  };
  const ghHosts = (token?: string) =>
    write(
      '.config/gh/hosts.yml',
      `github.com:\n    users:\n        dev:\n${token ? `    oauth_token: ${token}\n` : ''}    user: dev\n`,
    );
  const check = (extra: NodeJS.ProcessEnv = {}, host: PushCredentialHost = {}, def = org()) =>
    pushCredentialWarning(def, root, {
      env: { ...env, ...extra },
      home,
      platform: 'linux',
      mask: { available: true },
      sshConfigDir: sshDir,
      ...host,
    });
  return { home, root, run, sshDir, env, git, write, helper, ghHosts, check };
}

describe('push credentials under the Linux mask: who is checked', () => {
  const bare = () => world().check;

  it('warns for a confined push role with no credential, naming the role and the fix', () => {
    const w = bare()();
    expect(w).toMatch(/publisher/);
    expect(w).not.toMatch(/\bboss\b/);
    expect(w).toMatch(/runtime dir/);
    expect(w).toMatch(/export GH_TOKEN="\$\(gh auth token\)"/);
    expect(w).toMatch(/gh auth setup-git/);
  });

  it('says nothing off Linux or when the mask cannot run (the role is not confined)', () => {
    expect(bare()({}, { platform: 'darwin' })).toBeUndefined();
    expect(bare()({}, { platform: 'win32' })).toBeUndefined();
    expect(bare()({}, { mask: { available: false, reason: 'no bwrap' } })).toBeUndefined();
  });

  it.each([
    ['below push', { policy: { git: 'commit' } }],
    ['sessionless', { kind: 'endpoint', endpoint: { url: 'http://127.0.0.1:1/x' } }],
    ['in-process (vercel)', { runtime: 'vercel' }],
  ])('says nothing when the only other role is %s', (_what, publisher) => {
    const def = { ...org(), roles: [org().roles[0], { ...org().roles[1], ...publisher }] };
    expect(world().check({}, {}, def as never)).toBeUndefined();
  });
});

describe('push credentials under the Linux mask: HTTPS remote', () => {
  it('warns for a gh login kept in the keyring, even with gh as the git helper', () => {
    const w = world();
    w.ghHosts();
    w.helper(GH_HELPER);
    expect(w.check()).toMatch(/keyring/);
  });

  it.each(['GH_TOKEN', 'GITHUB_TOKEN'])('accepts %s with gh as the git helper', (name) => {
    const w = world();
    w.ghHosts();
    w.helper(GH_HELPER);
    expect(w.check({ [name]: MARKER })).toBeUndefined();
  });

  it('accepts a gh login stored in hosts.yml', () => {
    const w = world();
    w.ghHosts(MARKER);
    w.helper(GH_HELPER);
    expect(w.check()).toBeUndefined();
    expect(w.check({ GH_CONFIG_DIR: scratch('pc-gh-') })).toBeDefined();
  });

  it('honours a URL-scoped helper that resets the list, as `gh auth setup-git` writes it', () => {
    const w = world();
    w.helper('libsecret');
    w.git('config', '--add', 'credential.https://github.com.helper', '');
    w.git('config', '--add', 'credential.https://github.com.helper', GH_HELPER);
    expect(w.check({ GH_TOKEN: MARKER })).toBeUndefined();
  });

  it('warns when a token is set but git has no helper that works in the mask', () => {
    const w = world();
    w.helper('/usr/lib/git-core/git-credential-libsecret');
    const out = w.check({ GH_TOKEN: MARKER });
    expect(out).toMatch(/origin.*HTTPS/);
    expect(out).toMatch(/gh auth setup-git/);
    expect(out).not.toContain(MARKER);
  });

  it('accepts the store helper only with a non-empty credentials file', () => {
    const w = world();
    w.helper('store');
    expect(w.check()).toBeDefined();
    w.write('.git-credentials', '');
    expect(w.check()).toBeDefined();
    w.write('.git-credentials', `https://dev:${MARKER}@github.com\n`);
    expect(w.check()).toBeUndefined();
  });

  it('accepts the credential manager only with a store that needs no keyring', () => {
    const w = world();
    w.helper('manager');
    expect(w.check()).toBeDefined();
    expect(w.check({ GCM_CREDENTIAL_STORE: 'secretservice' })).toBeDefined();
    expect(w.check({ GCM_CREDENTIAL_STORE: 'plaintext' })).toBeUndefined();
  });

  it.each([
    ['a helper it does not know', (w: ReturnType<typeof world>) => w.helper('!my-helper')],
    ['a netrc file', (w: ReturnType<typeof world>) => w.write('.netrc', 'machine github.com\n')],
    [
      'an extra header',
      (w: ReturnType<typeof world>) =>
        w.git('config', 'http.https://github.com/.extraheader', `AUTHORIZATION: ${MARKER}`),
    ],
  ])('accepts %s', (_what, setup) => {
    const w = world();
    setup(w);
    expect(w.check()).toBeUndefined();
  });

  it('accepts a password in the push URL and never prints a URL', () => {
    expect(world(`https://dev:${MARKER}@github.com/acme/app.git`).check()).toBeUndefined();
    const w = world(`https://dev@github.com/acme/app.git`);
    const out = w.check();
    expect(out).toBeDefined();
    expect(out).not.toContain('github.com/acme');
  });

  it('with no remote, asks only for a gh credential', () => {
    const w = world('');
    expect(w.check()).toMatch(/GH_TOKEN/);
    expect(w.check({ GH_TOKEN: MARKER })).toBeUndefined();
  });
});

describe('push credentials under the Linux mask: SSH remote', () => {
  const socket = (dir: string) => {
    const s = join(dir, 'agent.sock');
    writeFileSync(s, '');
    return s;
  };

  it('does not count an agent socket under the runtime dir', () => {
    const w = world(SSH);
    const out = w.check({ SSH_AUTH_SOCK: socket(w.run), GH_TOKEN: MARKER });
    expect(out).toMatch(/origin.*SSH/);
    expect(out).toMatch(/agent socket/);
    expect(out).not.toContain(MARKER);
  });

  it('counts an agent socket outside the runtime dir', () => {
    expect(world(SSH).check({ SSH_AUTH_SOCK: socket(scratch('pc-agent-')) })).toBeUndefined();
  });

  it('counts a key file or an identity named in ~/.ssh/config', () => {
    const key = world(SSH);
    key.write('.ssh/id_ed25519', 'x');
    expect(key.check()).toBeUndefined();
    const cfg = world('ssh://git@github.com/acme/app.git');
    cfg.write('.ssh/config', 'Host github.com\n  IdentityFile ~/.ssh/deploy\n');
    expect(cfg.check()).toBeUndefined();
  });

  it('still reports a keyring gh login when SSH push works', () => {
    const w = world(SSH);
    w.write('.ssh/id_ed25519', 'x');
    w.ghHosts();
    const out = w.check();
    expect(out).toMatch(/keyring/);
    expect(out).not.toMatch(/SSH/);
    expect(w.check({ GH_TOKEN: MARKER })).toBeUndefined();
  });

  it('reports system ssh_config includes that ssh refuses inside the mask', () => {
    const w = world(SSH);
    w.write('.ssh/id_ed25519', 'x');
    writeFileSync(join(w.sshDir, '20-system.conf'), '');
    // A uid that owns none of the files: what root-owned files are to a role.
    const foreign = { uid: -1 };
    expect(w.check({}, foreign)).toMatch(/GIT_SSH_COMMAND="ssh -F /);
    expect(w.check({ GIT_SSH_COMMAND: 'ssh -F /dev/null' }, foreign)).toBeUndefined();
    expect(w.check()).toBeUndefined();
  });
});

// reason: the warning is only raised where the real bubblewrap mask would confine the role (#798)
describe.skipIf(!bubblewrapRuns('push credential warning at start'))('org start', () => {
  const daemons: OrgDaemon[] = [];
  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await Promise.all(daemons.splice(0).map((d) => d.stopAll().catch(() => {})));
  });

  it('warns on the console and the run record, and starts anyway', async () => {
    const w = world('');
    mkdirSync(join(w.root, '.monomind/orgs'), { recursive: true });
    writeFileSync(join(w.root, '.monomind/orgs/rel.json'), JSON.stringify(rawOrg()));
    for (const [k, v] of Object.entries(w.env)) vi.stubEnv(k, v as string);
    vi.stubEnv('GH_TOKEN', '');
    vi.stubEnv('GITHUB_TOKEN', '');
    vi.stubEnv('GH_CONFIG_DIR', '');
    vi.stubEnv('MONOMIND_MODEL_REFRESH', '0');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const queryFn = ({ prompt }: any) =>
      (async function* () {
        for await (const _ of prompt) yield { type: 'result', subtype: 'success', usage: {} };
      })();
    const d = new OrgDaemon(w.root, { queryFn: queryFn as any, forward: false, stopWaitMs: 100 });
    daemons.push(d);
    const running = await d.startOrg('rel');
    expect(warn.mock.calls.flat().join('\n')).toMatch(/org rel: push-level role.*publisher/);
    expect(running.busEvents().filter((e) => e.reason === 'push-credentials-missing')).toHaveLength(1);
  });
});
