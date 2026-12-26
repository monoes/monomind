// packages/@monomind/cli/src/orgrt/worktree-git.ts
// Hardened git execution and pure-filesystem worktree pointer verification for
// worktree-preserve.ts. Ensures a role-controlled worktree cannot trick the
// daemon into running core.fsmonitor, core.hooksPath, or content filters.
import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { gitConfigExecKeys } from '../commands/doctor-supply-chain-checks.js';

export const GIT_TIMEOUT_MS = 15_000;
export const REMOVE_TIMEOUT_MS = 30_000;

const HARDENED_GIT_SETTINGS: ReadonlyArray<readonly [string, string]> = [
  ['core.fsmonitor', 'false'],
  ['core.hooksPath', '/dev/null'],
  ['core.pager', 'cat'],
  ['log.showSignature', 'false'],
  ['submodule.recurse', 'false'],
];

const DROPPED_GIT_ENV = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_COMMON_DIR',
  'GIT_INDEX_FILE',
  'GIT_EXTERNAL_DIFF',
  'GIT_CONFIG_PARAMETERS',
] as const;

const EXTRA_WORKTREE_EXEC_KEY_RE =
  /^\s*(?:hookspath|fsmonitor|pager|editor|sshcommand|askpass|helper|command|program|process|clean|smudge|driver|textconv|path)\s*=/im;

export function safeRealpath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

export function firstErrorLine(err: unknown): string {
  const stderr = (err as { stderr?: string } | null)?.stderr?.trim();
  const msg = stderr || (err instanceof Error ? err.message : String(err));
  return msg.split('\n')[0] || 'unknown error';
}

function hardenedGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_ALLOW_PROTOCOL: '',
    GIT_NO_LAZY_FETCH: '1',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_TERMINAL_PROMPT: '0',
    GIT_PAGER: 'cat',
  };
  for (const key of DROPPED_GIT_ENV) delete env[key];
  const base = Number(env.GIT_CONFIG_COUNT) || 0;
  HARDENED_GIT_SETTINGS.forEach(([k, v], i) => {
    env[`GIT_CONFIG_KEY_${base + i}`] = k;
    env[`GIT_CONFIG_VALUE_${base + i}`] = v;
  });
  env.GIT_CONFIG_COUNT = String(base + HARDENED_GIT_SETTINGS.length);
  return env;
}

function settingsArgs(settings: ReadonlyArray<readonly [string, string]>): string[] {
  return settings.flatMap(([k, v]) => ['-c', `${k}=${v}`]);
}

function filterDisableSettings(dir: string, env: NodeJS.ProcessEnv): Array<[string, string]> {
  let keys = '';
  try {
    keys = execFileSync(
      'git',
      [
        ...settingsArgs(HARDENED_GIT_SETTINGS),
        '-C',
        dir,
        'config',
        '--null',
        '--name-only',
        '--get-regexp',
        '^filter\\..*\\.(clean|smudge|process|required)$',
      ],
      { env, encoding: 'utf8', timeout: GIT_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'ignore'] },
    );
  } catch (err) {
    if ((err as { status?: number } | null)?.status !== 1) throw err;
  }
  const names = new Set(
    keys
      .split('\0')
      .filter(Boolean)
      .map((key) => key.slice('filter.'.length, key.lastIndexOf('.'))),
  );
  const out: Array<[string, string]> = [];
  for (const name of names) {
    if (name.includes('=')) throw new Error('unsupported content filter name in git config');
    out.push(
      [`filter.${name}.clean`, ''],
      [`filter.${name}.smudge`, ''],
      [`filter.${name}.process`, ''],
      [`filter.${name}.required`, 'false'],
    );
  }
  return out;
}

/** Run git hardened against fsmonitor, hooks, submodule recursion, optional
 *  locks, and (when requested) configured content filters. */
export function hardenedGitOut(
  cwd: string,
  args: string[],
  opts: { timeout?: number; disableFilters?: boolean } = {},
): string {
  const env = hardenedGitEnv();
  const extra = opts.disableFilters ? filterDisableSettings(cwd, env) : [];
  return execFileSync('git', [...settingsArgs([...HARDENED_GIT_SETTINGS, ...extra]), ...args], {
    cwd,
    env,
    encoding: 'utf8',
    timeout: opts.timeout ?? GIT_TIMEOUT_MS,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

/** Verify `wtPath/.git` on disk WITHOUT invoking git inside `wtPath`:
 *  - `wtPath/.git` must be a regular file (not a symlink or directory),
 *  - its `gitdir:` must resolve to a real directory directly inside
 *    `<common git dir of repoRoot>/worktrees/`,
 *  - that metadata dir's `gitdir` back-pointer must resolve to `wtPath/.git`,
 *  - its `commondir` must resolve to `<common git dir of repoRoot>`,
 *  - its `config.worktree` (if present) must be a regular file with no
 *    executable git config keys. */
export function verifiedWorktreeGitDir(
  repoRoot: string,
  wtPath: string,
): { ok: true; gitDir: string; commonDir: string } | { ok: false; detail: string } {
  let commonDir: string;
  try {
    const raw = hardenedGitOut(repoRoot, [
      'rev-parse',
      '--path-format=absolute',
      '--git-common-dir',
    ]).trim();
    if (!raw) return { ok: false, detail: 'could not resolve repo common git dir' };
    commonDir = realpathSync(raw);
  } catch (err) {
    return { ok: false, detail: `could not resolve repo git dir: ${firstErrorLine(err)}` };
  }

  const dotGit = join(wtPath, '.git');
  try {
    const st = lstatSync(dotGit);
    if (!st.isFile() || st.isSymbolicLink()) {
      return { ok: false, detail: '.git is not a regular file' };
    }
  } catch {
    return { ok: false, detail: 'missing .git pointer in worktree' };
  }

  let rawGitDirTarget: string;
  try {
    const lines = readFileSync(dotGit, 'utf8')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (lines.length !== 1 || !lines[0].startsWith('gitdir:')) {
      return { ok: false, detail: 'malformed .git pointer file' };
    }
    rawGitDirTarget = lines[0].slice('gitdir:'.length).trim();
    if (!rawGitDirTarget) return { ok: false, detail: 'empty gitdir target in .git pointer' };
  } catch (err) {
    return { ok: false, detail: `could not read .git pointer: ${firstErrorLine(err)}` };
  }

  const resolvedGitDir = isAbsolute(rawGitDirTarget)
    ? rawGitDirTarget
    : resolve(wtPath, rawGitDirTarget);
  let realGitDir: string;
  try {
    const st = lstatSync(resolvedGitDir);
    if (!st.isDirectory() || st.isSymbolicLink()) {
      return { ok: false, detail: 'worktree gitdir is not a real directory' };
    }
    realGitDir = realpathSync(resolvedGitDir);
  } catch {
    return { ok: false, detail: 'worktree gitdir does not exist' };
  }

  let expectedWorktreesDir: string;
  try {
    expectedWorktreesDir = realpathSync(join(commonDir, 'worktrees'));
  } catch {
    return { ok: false, detail: 'repo has no worktrees metadata directory' };
  }
  if (dirname(realGitDir) !== expectedWorktreesDir) {
    return { ok: false, detail: 'worktree gitdir is outside repo worktrees directory' };
  }

  const backPtrPath = join(realGitDir, 'gitdir');
  try {
    const st = lstatSync(backPtrPath);
    if (!st.isFile() || st.isSymbolicLink()) {
      return { ok: false, detail: 'worktree back-pointer is not a regular file' };
    }
    const backRaw = readFileSync(backPtrPath, 'utf8').trim();
    const backResolved = isAbsolute(backRaw) ? backRaw : resolve(realGitDir, backRaw);
    if (safeRealpath(backResolved) !== safeRealpath(dotGit)) {
      return { ok: false, detail: 'worktree back-pointer does not match worktree path' };
    }
  } catch {
    return { ok: false, detail: 'missing or unreadable worktree back-pointer' };
  }

  const commonPtrPath = join(realGitDir, 'commondir');
  try {
    const st = lstatSync(commonPtrPath);
    if (!st.isFile() || st.isSymbolicLink()) {
      return { ok: false, detail: 'worktree commondir is not a regular file' };
    }
    const commonRaw = readFileSync(commonPtrPath, 'utf8').trim();
    const resolvedCommon = resolve(realGitDir, commonRaw);
    if (safeRealpath(resolvedCommon) !== commonDir) {
      return { ok: false, detail: 'worktree commondir does not match repo common dir' };
    }
  } catch {
    return { ok: false, detail: 'missing or unreadable worktree commondir' };
  }

  const configWorktree = join(realGitDir, 'config.worktree');
  try {
    const st = lstatSync(configWorktree);
    if (!st.isFile() || st.isSymbolicLink()) {
      return { ok: false, detail: 'config.worktree is not a regular file' };
    }
    const text = readFileSync(configWorktree, 'utf8');
    if (gitConfigExecKeys(text).length > 0 || EXTRA_WORKTREE_EXEC_KEY_RE.test(text)) {
      return { ok: false, detail: 'config.worktree sets executable git configuration' };
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code !== 'ENOENT') {
      return { ok: false, detail: 'could not inspect config.worktree' };
    }
  }

  return { ok: true, gitDir: realGitDir, commonDir };
}
