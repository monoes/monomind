/**
 * Release preflight script (Proposal 8): checks disk space, credentials, tools
 * and a clean tree in seconds before starting the release org, reusing
 * scripts/check-release-deps.mjs, and documented in release-preflight-setup.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  checkClaudeAuth,
  checkGhAuth,
  checkGitCleanTree,
  checkGitPush,
  checkNodeVersion,
  checkReleaseLock,
  formatPreflightReport,
  MIN_HOME_FREE_BYTES,
  resolveExecCommand,
  runReleasePreflight,
  // @ts-expect-error plain .mjs script without types
} from '../../scripts/release-preflight.mjs';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

type CmdResult = { status: number | null; stdout: string; stderr: string; error?: string };
type CmdHandler = (cmd: string, args: string[]) => CmdResult;

function passingRunCmd(overrides: Partial<Record<string, CmdResult>> = {}): CmdHandler {
  return (cmd, args) => {
    const key = `${cmd} ${args.join(' ')}`;
    for (const [pattern, res] of Object.entries(overrides)) {
      if (key.includes(pattern) && res) return res;
    }
    if (cmd === 'pnpm' && args[0] === '--version')
      return { status: 0, stdout: '10.34.10\n', stderr: '' };
    if (cmd === 'npm' && args[0] === '--version')
      return { status: 0, stdout: '11.15.0\n', stderr: '' };
    if (cmd === 'npm' && args[0] === 'ping') return { status: 0, stdout: 'Pong\n', stderr: '' };
    if (cmd === 'npm' && args[0] === 'whoami')
      return { status: 0, stdout: 'nokhodian\n', stderr: '' };
    if (cmd === 'git' && args[0] === '--version')
      return { status: 0, stdout: 'git version 2.45.0\n', stderr: '' };
    if (cmd === 'git' && args.includes('status')) return { status: 0, stdout: '', stderr: '' };
    if (cmd === 'git' && args.includes('symbolic-ref'))
      return { status: 0, stdout: 'main\n', stderr: '' };
    if (cmd === 'git' && args.includes('push'))
      return { status: 0, stdout: '', stderr: 'Everything up-to-date\n' };
    if (cmd === 'git' && args.includes('--global') && args.includes('user.name'))
      return { status: 0, stdout: 'nokhodian\n', stderr: '' };
    if (cmd === 'git' && args.includes('--global') && args.includes('user.email'))
      return { status: 0, stdout: 'nokhodian@gmail.com\n', stderr: '' };
    if (cmd === 'git' && args.includes('--local')) return { status: 1, stdout: '', stderr: '' };
    if (cmd === 'gh' && args[0] === '--version')
      return { status: 0, stdout: 'gh version 2.60.0\n', stderr: '' };
    if (cmd === 'gh' && args[0] === 'auth')
      return {
        status: 0,
        stdout:
          "github.com\n  Logged in to github.com account nokhodian\n  Token scopes: 'repo', 'workflow'\n",
        stderr: '',
      };
    if (cmd === 'curl' && args[0] === '--version')
      return { status: 0, stdout: 'curl 8.7.1\n', stderr: '' };
    if (cmd === 'claude' && args[0] === 'auth')
      return { status: 0, stdout: JSON.stringify({ loggedIn: true }), stderr: '' };
    if (args.some((a) => a.includes('generate-claude-trees.mjs')))
      return { status: 0, stdout: 'ok\n', stderr: '' };
    if (args.some((a) => a.includes('release-lock.mjs')))
      return { status: 0, stdout: 'no lock held\n', stderr: '' };
    return { status: 0, stdout: '', stderr: '' };
  };
}

function baseDeps(over: Record<string, unknown> = {}) {
  return {
    repoRoot,
    home: '/fake-home',
    platform: 'darwin',
    env: {},
    nodeVersion: 'v22.24.0',
    runCmd: async (cmd: string, args: string[]) => passingRunCmd()(cmd, args),
    readAvailableBytes: (dir: string) => (dir === '/fake-home' ? 50 * 1024 ** 3 : 10 * 1024 ** 3),
    checkWritable: (p: string) => ({ ok: true, detail: `${p} writable` }),
    sdkPin: () => '0.3.319',
    findSdkProblem: () => null,
    ...over,
  };
}

describe('release-preflight pure checks', () => {
  it('checks node version >= 20', () => {
    expect(checkNodeVersion('v22.24.0').status).toBe('PASS');
    expect(checkNodeVersion('v20.0.0').status).toBe('PASS');
    const old = checkNodeVersion('v18.19.0');
    expect(old.status).toBe('FAIL');
    expect(old.detail).toContain('18.19.0');
  });

  it('flags dirty tracked tree as FAIL and clean non-main branch as WARN', () => {
    expect(checkGitCleanTree({ statusOut: '', branch: 'main' }).status).toBe('PASS');
    const nonMain = checkGitCleanTree({ statusOut: '', branch: 'feat/test' });
    expect(nonMain.status).toBe('WARN');
    expect(nonMain.detail).toContain('feat/test');
    const dirty = checkGitCleanTree({ statusOut: ' M package.json\n', branch: 'main' });
    expect(dirty.status).toBe('FAIL');
    expect(dirty.remedy).toMatch(/commit or stash/i);
  });

  it('checks gh auth login, required scopes, and Linux GH_TOKEN guidance without printing tokens', () => {
    const ok = checkGhAuth({
      status: 0,
      output: "Logged in\nToken scopes: 'repo', 'workflow'",
      platform: 'darwin',
      env: {},
    });
    expect(ok.status).toBe('PASS');

    const missingScope = checkGhAuth({
      status: 0,
      output: "Logged in\nToken scopes: 'repo'",
      platform: 'darwin',
      env: {},
    });
    expect(missingScope.status).toBe('FAIL');
    expect(missingScope.remedy).toContain('gh auth refresh -s');

    const linuxNoToken = checkGhAuth({
      status: 0,
      output: "Logged in\nToken scopes: 'repo', 'workflow'",
      platform: 'linux',
      env: {},
    });
    expect(linuxNoToken.status).toBe('WARN');
    expect(linuxNoToken.remedy).toContain('export GH_TOKEN="$(gh auth token)"');

    const probeVal = 'probe-gh-auth-value';
    const linuxWithToken = checkGhAuth({
      status: 0,
      output: "Logged in\nToken scopes: 'repo', 'workflow'",
      platform: 'linux',
      env: { GH_TOKEN: probeVal },
    });
    expect(linuxWithToken.status).toBe('PASS');
    expect(JSON.stringify(linuxWithToken)).not.toContain(probeVal);
  });

  it('checks claude auth status', () => {
    expect(checkClaudeAuth({ status: 0, output: '{"loggedIn":true}' }).status).toBe('PASS');
    const out = checkClaudeAuth({ status: 0, output: '{"loggedIn":false}' });
    expect(out.status).toBe('FAIL');
    expect(out.remedy).toContain('claude login');
    const err = checkClaudeAuth({ status: 1, output: 'not logged in' });
    expect(err.status).toBe('FAIL');
  });

  it('passes release-lock only on exit 0 and fails on exit 2, exit 3, or crash/timeout', () => {
    expect(checkReleaseLock({ status: 0, stdout: 'free\n', stderr: '' }).status).toBe('PASS');
    const held = checkReleaseLock({ status: 3, stdout: 'held by run-1\n', stderr: '' });
    expect(held.status).toBe('FAIL');
    expect(held.detail).toContain('held');

    const gitErr = checkReleaseLock({
      status: 2,
      stdout: '',
      stderr: 'release-lock: not a git repository\n',
    });
    expect(gitErr.status).toBe('FAIL');
    expect(gitErr.detail).toContain('not a git repository');

    const timedOut = checkReleaseLock({
      status: null,
      stdout: '',
      stderr: '',
      error: 'Command timed out',
    });
    expect(timedOut.status).toBe('FAIL');
    expect(timedOut.detail).toContain('Command timed out');
  });

  it('surfaces git push rejection past the To <remote> line and leads with git fetch for stale origin/main', () => {
    expect(checkGitPush({ status: 0, stdout: '', stderr: 'Everything up-to-date\n' }).status).toBe(
      'PASS',
    );
    const stale = checkGitPush({
      status: 1,
      stdout: '',
      stderr: [
        'To https://github.com/monoes/monomind.git',
        ' ! [rejected]        origin/main -> main (non-fast-forward)',
        "error: failed to push some refs to 'https://github.com/monoes/monomind.git'",
      ].join('\n'),
    });
    expect(stale.status).toBe('FAIL');
    expect(stale.detail).toContain('non-fast-forward');
    expect(stale.detail).not.toBe(
      'git push --dry-run failed (To https://github.com/monoes/monomind.git)',
    );
    expect(stale.remedy).toMatch(/^Run `git fetch origin`/);

    const authErr = checkGitPush({
      status: 128,
      stdout: '',
      stderr: 'To https://github.com/monoes/monomind.git\nremote: Permission denied to foo.\n',
    });
    expect(authErr.status).toBe('FAIL');
    expect(authErr.detail).toContain('Permission denied');
    expect(authErr.remedy).toMatch(/auth/i);
  });

  it('routes Windows .cmd shims (npm, pnpm, claude) through cmd.exe /d /c while leaving git, node, and POSIX direct', () => {
    expect(resolveExecCommand('npm', ['--version'], { platform: 'win32', env: {} })).toEqual([
      'cmd.exe',
      ['/d', '/c', 'npm', '--version'],
    ]);
    expect(
      resolveExecCommand('pnpm', ['--version'], {
        platform: 'win32',
        env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
      }),
    ).toEqual(['C:\\Windows\\System32\\cmd.exe', ['/d', '/c', 'pnpm', '--version']]);
    expect(
      resolveExecCommand('claude', ['auth', 'status'], { platform: 'win32', env: {} }),
    ).toEqual(['cmd.exe', ['/d', '/c', 'claude', 'auth', 'status']]);
    expect(
      resolveExecCommand('git', ['-C', 'C:\\my repo', 'status'], { platform: 'win32', env: {} }),
    ).toEqual(['git', ['-C', 'C:\\my repo', 'status']]);
    expect(resolveExecCommand('npm', ['--version'], { platform: 'darwin', env: {} })).toEqual([
      'npm',
      ['--version'],
    ]);
    expect(resolveExecCommand('pnpm', ['--version'], { platform: 'linux', env: {} })).toEqual([
      'pnpm',
      ['--version'],
    ]);
  });
});

describe('runReleasePreflight', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it('passes when all tools, disk space, credentials and tree checks succeed', async () => {
    const res = await runReleasePreflight(baseDeps());
    expect(res.ok).toBe(true);
    expect(res.failures).toEqual([]);
    expect(res.checks.map((c: { group: string }) => c.group)).toEqual(
      expect.arrayContaining(['tools', 'disk', 'credentials', 'tree']),
    );
    const report = formatPreflightReport(res);
    expect(report).toContain('PASS');
  });

  it('fails fast on low home or /tmp disk space (reusing check-release-deps thresholds)', async () => {
    expect(MIN_HOME_FREE_BYTES).toBe(20 * 1024 ** 3);
    const res = await runReleasePreflight(
      baseDeps({
        readAvailableBytes: (dir: string) =>
          dir === '/fake-home' ? 5 * 1024 ** 3 : 512 * 1024 ** 2,
      }),
    );
    expect(res.ok).toBe(false);
    const failedNames = res.failures.map((c: { name: string }) => c.name);
    expect(failedNames).toContain('home-disk');
    expect(failedNames).toContain('tmp-disk');
  });

  it('fails on pnpm < 10, missing Claude SDK, dirty tree, held release lock, or missing git push auth', async () => {
    const run = passingRunCmd({
      'pnpm --version': { status: 0, stdout: '9.15.4\n', stderr: '' },
      'status --porcelain': { status: 0, stdout: ' M CHANGELOG.md\n', stderr: '' },
      'release-lock.mjs status': { status: 3, stdout: 'locked by run-1\n', stderr: '' },
      'push --dry-run': { status: 128, stdout: '', stderr: 'Permission denied' },
    });
    const res = await runReleasePreflight(
      baseDeps({
        runCmd: async (cmd: string, args: string[]) => run(cmd, args),
        findSdkProblem: () => '@anthropic-ai/claude-agent-sdk@0.3.319 is not installed',
      }),
    );
    expect(res.ok).toBe(false);
    const failedNames = res.failures.map((c: { name: string }) => c.name);
    expect(failedNames).toEqual(
      expect.arrayContaining(['pnpm', 'claude-sdk', 'git-clean', 'release-lock', 'git-push']),
    );
    const report = formatPreflightReport(res);
    expect(report).toContain('FAIL');
  });

  it('fails release-lock when release-lock.mjs exits 2 instead of passing', async () => {
    const run = passingRunCmd({
      'release-lock.mjs status': {
        status: 2,
        stdout: '',
        stderr: 'release-lock: not a git repository\n',
      },
    });
    const res = await runReleasePreflight(
      baseDeps({ runCmd: async (cmd: string, args: string[]) => run(cmd, args) }),
    );
    expect(res.ok).toBe(false);
    const lock = res.checks.find((c: { name: string }) => c.name === 'release-lock');
    expect(lock?.status).toBe('FAIL');
    expect(lock?.detail).toContain('not a git repository');
  });

  it('treats npm whoami failure and NODE_USE_ENV_PROXY as non-fatal warnings', async () => {
    const run = passingRunCmd({
      'npm whoami': { status: 1, stdout: '', stderr: 'ENEEDAUTH' },
    });
    const res = await runReleasePreflight(
      baseDeps({
        env: { NODE_USE_ENV_PROXY: '1' },
        runCmd: async (cmd: string, args: string[]) => run(cmd, args),
      }),
    );
    expect(res.ok).toBe(true);
    const warned = res.warnings.map((c: { name: string }) => c.name);
    expect(warned).toContain('npm-whoami');
    expect(warned).toContain('proxy-env');
  });

  it('does not create scratch directories in home during read-only writability checks', async () => {
    const tempHome = mkdtempSync(join(tmpdir(), 'rel-preflight-ro-'));
    dirs.push(tempHome);
    const { checkWritableTarget } = await import('../../scripts/release-preflight.mjs');
    const missingDir = join(tempHome, 'monomind-release');
    const r = checkWritableTarget(missingDir);
    expect(r.ok).toBe(true);
    // Confirm read-only: did not create missingDir
    mkdirSync(missingDir); // would throw EEXIST if checkWritableTarget had created it
  });

  it('is documented in .monomind/org-skills/release-preflight-setup/SKILL.md', () => {
    const skill = readFileSync(
      join(repoRoot, '.monomind', 'org-skills', 'release-preflight-setup', 'SKILL.md'),
      'utf8',
    );
    expect(skill).toContain('node scripts/release-preflight.mjs');
    expect(skill).toMatch(/before\s+(?:running|starting)/i);
  });
});
