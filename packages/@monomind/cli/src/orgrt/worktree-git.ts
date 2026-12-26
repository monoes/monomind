// packages/@monomind/cli/src/orgrt/worktree-git.ts
// Hardened git execution, pure-filesystem worktree verification, gitlink /
// nested-.git checks, ignored/index-flag parsing, and reflog tip discovery.
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { gitConfigExecKeys } from '../commands/doctor-supply-chain-checks.js';

export const GIT_TIMEOUT_MS = 15_000;
export const REMOVE_TIMEOUT_MS = 30_000;
// A large tree's file list runs to many megabytes; the default 1 MiB is not enough.
const MAX_GIT_OUTPUT = 256 * 1024 * 1024;
const MAX_NESTED_GIT_SCAN_ENTRIES = 200_000;

/** Ignored directories that are always regenerated and do not count as user work. */
export const REGENERATED_IGNORED_DIRS = [
  'node_modules',
  'dist',
  'build',
  'out',
  'target',
  'coverage',
  '.cache',
  '.turbo',
  '.next',
  '.venv',
  '__pycache__',
  '.monomind',
  '.claude/.cc-writes',
] as const;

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

const EXTENSION_KEYS =
  '^(filter\\..*\\.(clean|smudge|process|required)|hook\\..*\\.(command|event))$';
const MAX_INCLUDED_FILES = 100;

/** Entries of `git config -z --get-regexp`; a missing match is not an error. */
function configEntries(args: string[], env: NodeJS.ProcessEnv): string[] {
  try {
    return execFileSync('git', [...settingsArgs(HARDENED_GIT_SETTINGS), ...args], {
      env,
      encoding: 'utf8',
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: MAX_GIT_OUTPUT,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
      .split('\0')
      .filter(Boolean);
  } catch (err) {
    if ((err as { status?: number } | null)?.status !== 1) throw err;
    return [];
  }
}

/** Filter and hook keys of every included file, whatever its condition: one
 *  that is off here can be on inside the worktree git is about to work in. */
function includedKeys(dir: string, gitDirArgs: string[], env: NodeJS.ProcessEnv): string[] {
  const query = ['config', '--null', '--show-origin', '--type=path', '--get-regexp'];
  const includes = '^include(if\\..*)?\\.path$';
  // -z with --show-origin alternates `file:<path>` and `key\nvalue`.
  const targets = (entries: string[], base: string): string[] => {
    const out: string[] = [];
    for (let i = 0; i + 1 < entries.length; i += 2) {
      const origin = resolve(base, entries[i].slice(entries[i].indexOf(':') + 1));
      const value = entries[i + 1].slice(entries[i + 1].indexOf('\n') + 1);
      out.push(resolve(dirname(origin), value));
    }
    return out;
  };
  const found = configEntries(['-C', dir, ...gitDirArgs, ...query, includes], env);
  if (found.length === 0) return [];
  // A repository's own config is named relative to its top level.
  let top = dir;
  try {
    top = execFileSync('git', ['-C', dir, 'rev-parse', '--show-toplevel'], {
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    /* bare repository or admin directory: origins are absolute */
  }
  const keys: string[] = [];
  const pending = targets(found, top);
  const seen = new Set<string>();
  while (pending.length > 0) {
    const file = pending.pop()!;
    if (seen.has(file) || !existsSync(file)) continue;
    seen.add(file);
    if (seen.size > MAX_INCLUDED_FILES) throw new Error('too many included git config files');
    const base = ['config', '--file', file];
    keys.push(
      ...configEntries([...base, '--null', '--name-only', '--get-regexp', EXTENSION_KEYS], env),
    );
    pending.push(...targets(configEntries([...base, ...query.slice(1), includes], env), top));
  }
  return keys;
}

/** `-c` overrides turning off every configured hook command (which
 *  core.hooksPath does not cover) and, unless `keepFilters`, content filter. */
function extensionDisableSettings(
  dir: string,
  gitDirArgs: string[],
  env: NodeJS.ProcessEnv,
  keepFilters: boolean,
): Array<[string, string]> {
  const keys = [
    ...configEntries(
      ['-C', dir, ...gitDirArgs, 'config', '--null', '--name-only', '--get-regexp', EXTENSION_KEYS],
      env,
    ),
    ...includedKeys(dir, gitDirArgs, env),
  ];
  const names = new Set(keys.map((key) => key.slice(0, key.lastIndexOf('.'))));
  const out: Array<[string, string]> = [];
  for (const name of names) {
    if (name.includes('=')) throw new Error('unsupported filter or hook name in git config');
    if (name.startsWith('hook.')) out.push([`${name}.enabled`, 'false']);
    else if (!keepFilters) {
      out.push(
        [`${name}.clean`, ''],
        [`${name}.smudge`, ''],
        [`${name}.process`, ''],
        [`${name}.required`, 'false'],
      );
    }
  }
  return out;
}

/** Run git hardened against fsmonitor, hooks, submodule recursion, optional
 *  locks and content filters. `keepFilters` is for checkouts, which need the
 *  operator's smudge filters (git-lfs). */
export function hardenedGitOut(
  cwd: string,
  args: string[],
  opts: { timeout?: number; keepFilters?: boolean; input?: string } = {},
): string {
  const env = hardenedGitEnv();
  const gitDirArgs = args[0]?.startsWith('--git-dir=') ? [args[0]] : [];
  const extra = extensionDisableSettings(cwd, gitDirArgs, env, !!opts.keepFilters);
  return execFileSync('git', [...settingsArgs([...HARDENED_GIT_SETTINGS, ...extra]), ...args], {
    cwd,
    env,
    encoding: 'utf8',
    timeout: opts.timeout ?? GIT_TIMEOUT_MS,
    input: opts.input,
    maxBuffer: MAX_GIT_OUTPUT,
    stdio: [opts.input !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
  });
}

/** Verify `wtPath/.git` on disk WITHOUT invoking git inside `wtPath`. Works on
 *  git older than 2.31 (resolves relative `--git-common-dir` against repoRoot). */
export function verifiedWorktreeGitDir(
  repoRoot: string,
  wtPath: string,
): { ok: true; gitDir: string; commonDir: string } | { ok: false; detail: string } {
  let commonDir: string;
  try {
    const raw = hardenedGitOut(repoRoot, ['rev-parse', '--git-common-dir']).trim();
    if (!raw) return { ok: false, detail: 'could not resolve repo common git dir' };
    commonDir = realpathSync(resolve(repoRoot, raw));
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

/** Detect gitlinks (mode 160000 in index or HEAD tree) and nested `.git`
 *  entries without ever entering a submodule or a regenerated directory.
 *  Fail-closed on scan error. */
export function detectGitlinksOrNestedGit(wtPath: string): { found: boolean; detail?: string } {
  try {
    const idxOut = hardenedGitOut(wtPath, ['ls-files', '-s', '-z']);
    for (const entry of idxOut.split('\0')) {
      if (entry.startsWith('160000 ')) {
        return {
          found: true,
          detail: `index contains gitlink (${entry.split('\t')[1] ?? 'submodule'})`,
        };
      }
    }
    const headOut = hardenedGitOut(wtPath, ['ls-tree', '-r', '-z', 'HEAD']);
    for (const entry of headOut.split('\0')) {
      if (entry.startsWith('160000 ')) {
        return {
          found: true,
          detail: `HEAD tree contains gitlink (${entry.split('\t')[1] ?? 'submodule'})`,
        };
      }
    }
  } catch (err) {
    return { found: true, detail: `could not inspect gitlinks: ${firstErrorLine(err)}` };
  }

  // Scan the filesystem for nested .git entries without following symlinks.
  const stack: string[] = [wtPath];
  let seen = 0;
  while (stack.length > 0) {
    const dir = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      return {
        found: true,
        detail: `could not scan worktree for nested .git: ${firstErrorLine(err)}`,
      };
    }
    for (const entry of entries) {
      if (++seen > MAX_NESTED_GIT_SCAN_ENTRIES) {
        return { found: true, detail: 'worktree too large to verify absence of nested .git' };
      }
      if (dir === wtPath && entry.name === '.git') continue;
      if (entry.name.toLowerCase() === '.git') {
        return { found: true, detail: `nested .git entry at ${join(dir, entry.name)}` };
      }
      if (entry.isDirectory() && !entry.isSymbolicLink()) {
        const sub = join(dir, entry.name);
        if (!isInsideRegeneratedDir(sub.slice(wtPath.length + 1))) stack.push(sub);
      }
    }
  }
  return { found: false };
}

export function isInsideRegeneratedDir(relPath: string): boolean {
  const norm = relPath.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '');
  if (!norm) return false;
  for (const dir of REGENERATED_IGNORED_DIRS) {
    if (norm === dir || norm.startsWith(`${dir}/`)) return true;
    if (!dir.includes('/')) {
      const segs = norm.split('/');
      if (segs.includes(dir)) return true;
    }
  }
  return false;
}

/** Parse `git status --porcelain=v1 -z --untracked-files=all --ignored=matching`. */
export function parsePorcelainZ(out: string): {
  dirtyEntries: number;
  /** Those that only differ in the working tree from what is staged. */
  modifiedFiles: string[];
  ignoredFiles: string[];
} {
  const tokens = out.split('\0');
  let dirtyEntries = 0;
  const modifiedFiles: string[] = [];
  const ignoredFiles: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const rec = tokens[i];
    if (!rec || rec.length < 4) continue;
    const xy = rec.slice(0, 2);
    const path = rec.slice(3);
    if (xy[0] === 'R' || xy[0] === 'C' || xy[1] === 'R' || xy[1] === 'C') i++;
    if (xy === '!!') {
      if (!isInsideRegeneratedDir(path)) ignoredFiles.push(path);
    } else {
      dirtyEntries++;
      if (xy === ' M') modifiedFiles.push(path);
    }
  }
  return { dirtyEntries, modifiedFiles, ignoredFiles };
}

/** Do all of `files` go through a content filter (git-lfs, …)? */
export function allFiltered(wtPath: string, files: string[]): boolean {
  if (files.length === 0) return false;
  const out = hardenedGitOut(wtPath, ['check-attr', '-z', '--stdin', 'filter'], {
    input: `${files.join('\0')}\0`,
  }).split('\0');
  // Triples: path, attribute, value.
  return files.every((_, k) => !['', 'unspecified', 'unset'].includes(out[k * 3 + 2] ?? ''));
}

/** Return tracked paths carrying `--assume-unchanged` (lowercase tag) or
 *  `--skip-worktree` (`S`/`s`) in the worktree index. */
export function findHiddenIndexFlagFiles(wtPath: string): string[] {
  const out = hardenedGitOut(wtPath, ['ls-files', '-v', '-z']);
  const flagged: string[] = [];
  for (const rec of out.split('\0')) {
    if (rec.length < 3) continue;
    const tag = rec[0];
    if (tag === 'S' || (tag >= 'a' && tag <= 'z')) {
      flagged.push(rec.slice(2));
    }
  }
  return flagged;
}
