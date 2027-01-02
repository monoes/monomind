#!/usr/bin/env node
/**
 * Fast operator preflight to run BEFORE starting `monomind org run release`.
 *
 *   node scripts/release-preflight.mjs [--json]
 *
 * Checks disk space, credentials, required tools and a clean tracked git tree
 * in seconds (read-only, never prints tokens), reusing the host checks in
 * scripts/check-release-deps.mjs so blockers fail fast instead of stalling a
 * live release org on a human question.
 */
import { execFile } from 'node:child_process';
import { accessSync, existsSync, constants as fsConstants } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  claudeSdkPin,
  findClaudeSdkProblem,
  findPnpmVersionProblem,
  findProxyEnvProblem,
  findTmpFreeSpaceProblem,
  MIN_TMP_FREE_BYTES,
  readAvailableBytes,
} from './check-release-deps.mjs';

const defaultRepoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

/** Minimum absolute free space required on `$HOME` (20 GiB). */
export const MIN_HOME_FREE_BYTES = 20 * 1024 ** 3;
export const MIN_NODE_MAJOR = 20;
const CMD_TIMEOUT_MS = 15_000;

const check = (group, name, status, detail, remedy) =>
  remedy ? { group, name, status, detail, remedy } : { group, name, status, detail };
const pass = (g, n, d) => check(g, n, 'PASS', d);
const warn = (g, n, d, r) => check(g, n, 'WARN', d, r);
const fail = (g, n, d, r) => check(g, n, 'FAIL', d, r);

const linesOf = (text) =>
  `${text ?? ''}`
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
const firstLine = (text) => linesOf(text)[0];
const failWhy = (res) => res.error || firstLine(res.stderr || res.stdout) || `exit ${res.status}`;
const WIN32_SHIM_CMDS = new Set(['npm', 'pnpm', 'claude']);

/** Route Windows `.cmd` shims (`npm`, `pnpm`, `claude`) through `cmd.exe /d /c` without `shell: true`. */
export function resolveExecCommand(
  cmd,
  args,
  { platform = process.platform, env = process.env } = {},
) {
  if (platform === 'win32' && WIN32_SHIM_CMDS.has(cmd))
    return [env.ComSpec || env.COMSPEC || 'cmd.exe', ['/d', '/c', cmd, ...args]];
  return [cmd, args];
}

/** Run a command non-interactively with no shell, bounded by CMD_TIMEOUT_MS. */
function defaultRunCmd(cmd, args, opts = {}) {
  const env = { GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', ...(opts.env ?? process.env) };
  const [execCmd, execArgs] = resolveExecCommand(cmd, args, {
    platform: opts.platform ?? process.platform,
    env,
  });
  const execOpts = {
    cwd: opts.cwd,
    env,
    timeout: opts.timeout ?? CMD_TIMEOUT_MS,
    encoding: 'utf8',
    maxBuffer: 1024 * 1024,
    windowsHide: true,
  };
  return new Promise((res) => {
    const child = execFile(execCmd, execArgs, execOpts, (err, stdout, stderr) => {
      if (!err) return res({ status: 0, stdout: stdout ?? '', stderr: stderr ?? '' });
      const status = typeof err.code === 'number' ? err.code : null;
      res({
        status,
        stdout: stdout ?? '',
        stderr: stderr ?? '',
        error: status === null ? err.message : undefined,
      });
    });
    child.stdin?.end();
  });
}

/** Check `node --version` major >= MIN_NODE_MAJOR. */
export function checkNodeVersion(version = process.version) {
  const m = /^v?(\d+)\./.exec(`${version ?? ''}`.trim());
  const bad = (d, r) => fail('tools', 'node', d, r);
  if (!m)
    return bad(
      `unrecognized node version "${version ?? ''}"`,
      `Install Node >= ${MIN_NODE_MAJOR}.`,
    );
  if (Number(m[1]) < MIN_NODE_MAJOR)
    return bad(`node ${version} (< ${MIN_NODE_MAJOR})`, `Switch to Node >= ${MIN_NODE_MAJOR}.`);
  return pass('tools', 'node', `node ${version}`);
}

/** Check tracked git cleanliness and branch (non-main is WARN, dirty is FAIL). */
export function checkGitCleanTree({ statusOut, branch, error }) {
  if (error)
    return fail(
      'tree',
      'git-clean',
      `git status failed: ${error}`,
      'Run from a valid git checkout.',
    );
  const lines = linesOf(statusOut);
  if (lines.length > 0) {
    const d = `${lines.length} modified tracked file(s) in working tree`;
    return fail(
      'tree',
      'git-clean',
      d,
      'Commit or stash tracked changes before starting the release org.',
    );
  }
  const b = `${branch ?? ''}`.trim();
  if (b && b !== 'main') {
    const d = `clean tracked tree on branch "${b}" (not main; LOCAL MAIN SYNC expects main)`;
    return warn(
      'tree',
      'git-clean',
      d,
      'Switch to main or pass an explicit target to the release org.',
    );
  }
  return pass('tree', 'git-clean', b ? `clean tracked tree on ${b}` : 'clean tracked tree');
}

/** Check `gh auth status`, required scopes, and Linux GH_TOKEN guidance (never prints tokens). */
export function checkGhAuth({ status, output, error, platform = process.platform, env = {} }) {
  const text = `${output ?? ''}`;
  const ghFail = (d, r) => fail('credentials', 'gh-auth', d, r);
  if (error || status !== 0) {
    const why = error || firstLine(text) || `exit ${status}`;
    const r =
      platform === 'linux'
        ? 'Run `gh auth login`, `gh auth setup-git`, and `export GH_TOKEN="$(gh auth token)"` before starting the org.'
        : 'Run `gh auth login` (with repo and workflow scopes).';
    return ghFail(`gh not authenticated (${why})`, r);
  }
  const scopeMatch = /Token scopes:\s*(.+)/i.exec(text);
  if (scopeMatch) {
    const scopes = scopeMatch[1].toLowerCase();
    const missing = ['repo', 'workflow'].filter((s) => !new RegExp(`\\b${s}\\b`).test(scopes));
    if (missing.length > 0) {
      const r = `Run \`gh auth refresh -s ${missing.join(',')}\`${platform === 'linux' ? ' and re-export GH_TOKEN' : ''}.`;
      return ghFail(`gh token missing scope(s): ${missing.join(', ')}`, r);
    }
  }
  if (platform === 'linux' && !env.GH_TOKEN) {
    const d = 'gh logged in, but GH_TOKEN is unset on Linux (hidden inside authority mask, #854)';
    const r =
      'Run `gh auth setup-git` once and `export GH_TOKEN="$(gh auth token)"` before starting `monomind org run release`.';
    return warn('credentials', 'gh-auth', d, r);
  }
  return pass('credentials', 'gh-auth', 'gh authenticated with required scopes');
}

/** Check `git push --dry-run` result, surfacing the rejection line past `To <remote>`. */
export function checkGitPush(res) {
  if (!res.error && res.status === 0)
    return pass('credentials', 'git-push', 'origin push --dry-run ok');
  const combined = `${res.stderr ?? ''}\n${res.stdout ?? ''}`;
  const lines = linesOf(combined);
  const raw =
    res.error ||
    lines.find((l) => /^!\s+\[|^fatal:|^remote:|^error:/i.test(l)) ||
    lines.find((l) => !/^To\s+\S/.test(l)) ||
    lines[0] ||
    `exit ${res.status}`;
  const isStaleRef =
    /non-fast-forward|fetch first|behind its remote|src refspec .* does not match/i.test(combined);
  const remedy = isStaleRef
    ? 'Run `git fetch origin` to update stale `origin/main` and re-run preflight.'
    : 'Check git remote auth (`gh auth setup-git` or SSH keys) and `git fetch origin`.';
  return fail(
    'credentials',
    'git-push',
    `git push --dry-run failed (${raw.replace(/\s+/g, ' ')})`,
    remedy,
  );
}

/** Check `scripts/release-lock.mjs status` (only exit 0 passes; 3 = held; anything else = failed). */
export function checkReleaseLock(res) {
  if (!res.error && res.status === 0) return pass('tree', 'release-lock', 'no release lock held');
  if (!res.error && res.status === 3) {
    const holder = firstLine(res.stdout || res.stderr) || 'active run';
    const r =
      'Wait for the active release run to finish, or check `node scripts/release-lock.mjs status`.';
    return fail('tree', 'release-lock', `release lock is held (${holder})`, r);
  }
  const r = 'Run `node scripts/release-lock.mjs status` to diagnose why the lock check failed.';
  return fail('tree', 'release-lock', `release lock check failed (${failWhy(res)})`, r);
}

/** Check `claude auth status` output without leaking credentials. */
export function checkClaudeAuth({ status, output, error }) {
  const text = `${output ?? ''}`.trim();
  const remedy = 'Run `claude login` before starting the release org.';
  if (!error) {
    try {
      const parsed = JSON.parse(text);
      if (parsed?.loggedIn === false)
        return fail(
          'credentials',
          'claude-auth',
          'claude is not logged in (loggedIn: false)',
          remedy,
        );
      if (status === 0 && parsed?.loggedIn === true)
        return pass('credentials', 'claude-auth', 'claude logged in');
    } catch {
      if (/not logged in|loggedIn["']?\s*:\s*false/i.test(text))
        return fail('credentials', 'claude-auth', 'claude is not logged in', remedy);
    }
  }
  if (error || status !== 0) {
    const why = error || firstLine(text) || `exit ${status}`;
    return fail('credentials', 'claude-auth', `claude auth check failed (${why})`, remedy);
  }
  return pass('credentials', 'claude-auth', 'claude logged in');
}

/** Read-only check that `targetPath` (or its nearest existing ancestor) is writable. */
export function checkWritableTarget(targetPath) {
  let cur = resolve(targetPath);
  while (!existsSync(cur)) {
    const parent = dirname(cur);
    if (parent === cur)
      return { ok: false, detail: `${targetPath} has no existing parent directory` };
    cur = parent;
  }
  try {
    accessSync(cur, fsConstants.W_OK);
    const note = cur === resolve(targetPath) ? 'writable' : `parent ${cur} writable`;
    return { ok: true, detail: `${targetPath} (${note})` };
  } catch (err) {
    return {
      ok: false,
      detail: `${cur} is not writable (${err?.code || err?.message || 'EACCES'})`,
    };
  }
}

function checkDiskTarget({ name, path, minBytes, readBytes }) {
  let avail;
  let error;
  try {
    avail = readBytes(path);
  } catch (err) {
    error = err?.message || String(err);
  }
  const problem = findTmpFreeSpaceProblem({ availableBytes: avail, error, path, minBytes });
  return problem
    ? fail('disk', name, problem, `Free disk space on ${path} before starting the release org.`)
    : pass('disk', name, `${path}: ${(avail / 1024 ** 3).toFixed(1)} GiB free`);
}

function checkGitIdentity(gName, gEmail, lName) {
  const id = (d, r) => warn('credentials', 'git-identity', d, r);
  if (!gName || !gEmail)
    return id(
      'global git user.name or user.email is unset',
      'Configure global git user.name and user.email.',
    );
  if (lName) {
    const d = `repo-local git user.name is set ("${lName}"); release org expects it unset`;
    return id(d, 'Run `git config --local --unset user.name` (and `user.email` if set).');
  }
  return pass('credentials', 'git-identity', `global ${gName} <${gEmail}>, no repo-local override`);
}

function binaryCheck(name, res) {
  if (res.status === 0)
    return pass('tools', name, firstLine(res.stdout || res.stderr) || `${name} ok`);
  return fail(
    'tools',
    name,
    `${name} unavailable (${failWhy(res)})`,
    `Install ${name} and ensure it is on PATH.`,
  );
}

/** Run every release preflight check concurrently and return a structured result. */
export async function runReleasePreflight({
  repoRoot = defaultRepoRoot,
  home = homedir(),
  platform = process.platform,
  env = process.env,
  nodeVersion = process.version,
  runCmd = defaultRunCmd,
  readAvailableBytes: readBytes = readAvailableBytes,
  checkWritable = checkWritableTarget,
  sdkPin = () => claudeSdkPin(repoRoot),
  findSdkProblem = findClaudeSdkProblem,
} = {}) {
  const started = Date.now();
  const execOpts = { cwd: repoRoot, env, platform };
  const run = (cmd, args) => runCmd(cmd, args, execOpts);
  const cliBins = ['npm', 'git', 'gh', 'curl'];

  const script = (name, ...args) =>
    run(process.execPath, [join(repoRoot, 'scripts', name), ...args]);
  const git = (...args) => run('git', ['-C', repoRoot, ...args]);
  const [
    pnpmRes,
    binRes,
    treeProbeRes,
    gitStatusRes,
    gitBranchRes,
    lockRes,
    ghAuthRes,
    gitPushRes,
    gitNameRes,
    gitEmailRes,
    gitLocalNameRes,
    npmPingRes,
    npmWhoamiRes,
    claudeAuthRes,
  ] = await Promise.all([
    run('pnpm', ['--version']),
    Promise.all(cliBins.map((b) => run(b, ['--version']))),
    script('generate-claude-trees.mjs', '--probe', '--host-only'),
    git('status', '--porcelain', '--untracked-files=no'),
    git('symbolic-ref', '--short', 'HEAD'),
    script('release-lock.mjs', 'status'),
    run('gh', ['auth', 'status']),
    git('push', '--dry-run', 'origin', 'origin/main:refs/heads/main'),
    run('git', ['config', '--global', '--get', 'user.name']),
    run('git', ['config', '--global', '--get', 'user.email']),
    git('config', '--local', '--get', 'user.name'),
    run('npm', ['ping']),
    run('npm', ['whoami']),
    run('claude', ['auth', 'status']),
  ]);

  const pnpmProblem =
    pnpmRes.status === 0
      ? findPnpmVersionProblem({ version: pnpmRes.stdout })
      : findPnpmVersionProblem({ error: failWhy(pnpmRes) });
  const proxyProblem = findProxyEnvProblem({ env });
  const pin = sdkPin();
  const sdkProblem = findSdkProblem({ pin, env, home });
  const tmpTarget = platform === 'win32' ? tmpdir() : '/tmp';
  const scratchTargets = [
    join(home, 'mrg-tmp'),
    join(home, 'monomind-release'),
    ...(platform === 'win32' ? [] : ['/var/tmp/mrg-tmp']),
  ];
  const badScratch = scratchTargets.map((p) => checkWritable(p)).filter((r) => !r.ok);
  const [gName, gEmail] = [gitNameRes.stdout.trim(), gitEmailRes.stdout.trim()];
  const lName = gitLocalNameRes.status === 0 ? gitLocalNameRes.stdout.trim() : '';
  const out = (r) => `${r.stdout}\n${r.stderr}`;
  const npmUser = npmWhoamiRes.status === 0 ? npmWhoamiRes.stdout.trim() : '';
  const checks = [
    // 1. TOOLS (reusing scripts/check-release-deps.mjs)
    checkNodeVersion(nodeVersion),
    pnpmProblem
      ? fail(
          'tools',
          'pnpm',
          pnpmProblem,
          'Put pnpm >= 10 first on PATH before running the release org.',
        )
      : pass('tools', 'pnpm', `pnpm ${pnpmRes.stdout.trim()}`),
    ...cliBins.map((b, i) => binaryCheck(b, binRes[i])),
    proxyProblem
      ? warn(
          'tools',
          'proxy-env',
          proxyProblem,
          'Unset NODE_USE_ENV_PROXY or run build/test steps with `env -u NODE_USE_ENV_PROXY`.',
        )
      : pass('tools', 'proxy-env', 'NODE_USE_ENV_PROXY unset'),
    sdkProblem
      ? fail('tools', 'claude-sdk', sdkProblem, 'Run `monomind deps install` outside any org role.')
      : pass('tools', 'claude-sdk', `@anthropic-ai/claude-agent-sdk@${pin} installed`),
    treeProbeRes.status === 0
      ? pass('tools', 'tree-generator', 'host probe passed')
      : fail(
          'tools',
          'tree-generator',
          `generate-claude-trees.mjs --probe --host-only failed (${failWhy(treeProbeRes)})`,
          'Fix the tree-generator host error before starting the release org.',
        ),

    // 2. DISK SPACE (reusing scripts/check-release-deps.mjs)
    checkDiskTarget({ name: 'home-disk', path: home, minBytes: MIN_HOME_FREE_BYTES, readBytes }),
    checkDiskTarget({ name: 'tmp-disk', path: tmpTarget, minBytes: MIN_TMP_FREE_BYTES, readBytes }),
    badScratch.length === 0
      ? pass('disk', 'scratch-dirs', `${scratchTargets.join(', ')} writable`)
      : fail(
          'disk',
          'scratch-dirs',
          badScratch.map((r) => r.detail).join('; '),
          'Create or grant write access to the scratch dirs (e.g. `mkdir -p /var/tmp/mrg-tmp`).',
        ),

    // 3. CREDENTIALS
    checkGhAuth({
      status: ghAuthRes.status,
      output: out(ghAuthRes),
      error: ghAuthRes.error,
      platform,
      env,
    }),
    checkGitPush(gitPushRes),
    checkGitIdentity(gName, gEmail, lName),
    npmPingRes.status === 0
      ? pass('credentials', 'npm-ping', 'npm registry reachable')
      : fail(
          'credentials',
          'npm-ping',
          `npm ping failed (${failWhy(npmPingRes)})`,
          'Check network connectivity and npm registry configuration.',
        ),
    npmUser
      ? pass('credentials', 'npm-whoami', `logged in as ${npmUser}`)
      : warn(
          'credentials',
          'npm-whoami',
          'not logged in to npm (optional: CI publishes via OIDC; needed only for dist-tag repair)',
          'Run `npm login` if dist-tag repair may be needed.',
        ),
    checkClaudeAuth({
      status: claudeAuthRes.status,
      output: out(claudeAuthRes),
      error: claudeAuthRes.error,
    }),

    // 4. CLEAN TREE & LOCK
    checkGitCleanTree({
      statusOut: gitStatusRes.stdout,
      branch: gitBranchRes.status === 0 ? gitBranchRes.stdout : '',
      error: gitStatusRes.status === 0 ? undefined : failWhy(gitStatusRes),
    }),
    checkReleaseLock(lockRes),
  ];

  const failures = checks.filter((c) => c.status === 'FAIL');
  const warnings = checks.filter((c) => c.status === 'WARN');
  return {
    ok: failures.length === 0,
    checks,
    failures,
    warnings,
    durationMs: Date.now() - started,
  };
}

/** Render a concise, human-readable preflight table with remedies. */
export function formatPreflightReport(result) {
  const lines = result.checks.map(
    (c) => `  [${c.status}] ${c.group.padEnd(11)} ${c.name.padEnd(15)} ${c.detail}`,
  );
  const actionable = [...result.failures, ...result.warnings].filter((c) => c.remedy);
  if (actionable.length > 0) {
    lines.push(
      '',
      'Remedies:',
      ...actionable.map((c) => `  - ${c.name} (${c.status}): ${c.remedy}`),
    );
  }
  const secs = (result.durationMs / 1000).toFixed(1);
  const summary = result.ok
    ? `✓ release preflight passed (${result.checks.length} checks, ${result.warnings.length} warning(s), ${secs}s)`
    : `✗ release preflight failed (${result.failures.length} failure(s), ${result.warnings.length} warning(s), ${secs}s)`;
  lines.push('', summary);
  return lines.join('\n');
}

const isMain =
  Boolean(process.argv[1]) && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  runReleasePreflight()
    .then((result) => {
      console.log(
        process.argv.includes('--json')
          ? JSON.stringify(result, null, 2)
          : formatPreflightReport(result),
      );
      process.exit(result.ok ? 0 : 1);
    })
    .catch((err) => {
      console.error(`✗ release preflight error: ${err?.message || err}`);
      process.exit(1);
    });
}
