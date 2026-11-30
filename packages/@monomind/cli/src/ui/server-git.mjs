// git, and processes that run git, in the dashboard's project directories:
// fixed settings, so what a call does does not depend on a repository's config.
import { execFileSync } from 'node:child_process';
import path from 'node:path';

const SETTINGS = [
  ['core.fsmonitor', 'false'],
  ['core.hooksPath', '/dev/null'],
  ['core.pager', 'cat'],
  ['log.showSignature', 'false'],
  ['submodule.recurse', 'false'],
  ['diff.ignoreSubmodules', 'all'],
];
// Inherited variables that would point git elsewhere or replace SETTINGS.
const DROPPED = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_COMMON_DIR',
  'GIT_INDEX_FILE',
  'GIT_EXTERNAL_DIFF',
  'GIT_CONFIG_PARAMETERS',
];
// A working directory outside every project (it matters for lookup on Windows).
const NEUTRAL_CWD = path.dirname(process.execPath);

function baseEnv(env) {
  const out = {
    ...env,
    GIT_ALLOW_PROTOCOL: '', // read-only calls: no transport
    GIT_NO_LAZY_FETCH: '1',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_TERMINAL_PROMPT: '0',
    GIT_PAGER: 'cat',
    NoDefaultCurrentDirectoryInExePath: '1',
  };
  for (const key of DROPPED) delete out[key];
  return out;
}

const asArgs = (settings) => settings.flatMap(([key, value]) => ['-c', `${key}=${value}`]);

/** Settings that empty every content filter configured for `dir`. */
function filterSettings(dir, env) {
  let keys = '';
  try {
    keys = execFileSync(
      'git',
      [
        ...asArgs(SETTINGS),
        '-C',
        dir,
        'config',
        '--null',
        '--name-only',
        '--get-regexp',
        '^filter\\..*\\.(clean|smudge|process|required)$',
      ],
      { cwd: NEUTRAL_CWD, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
    );
  } catch (err) {
    if (err.status !== 1) throw err; // 1: no filter is configured
  }
  const names = new Set(
    keys
      .split('\0')
      .filter(Boolean)
      .map((key) => key.slice('filter.'.length, key.lastIndexOf('.'))),
  );
  return [...names].flatMap((name) => [
    [`filter.${name}.clean`, ''],
    [`filter.${name}.smudge`, ''],
    [`filter.${name}.process`, ''],
    [`filter.${name}.required`, 'false'],
  ]);
}

/** Run `git <args>` on the repository at `dir`; returns stdout. Throws when git
 *  fails, or when a filter's name cannot be passed as a `-c` setting. */
export function runGit(dir, args, { timeout = 5000, maxBuffer = 64 * 1024 * 1024 } = {}) {
  const root = path.resolve(dir);
  const env = baseEnv(process.env);
  const settings = [...SETTINGS, ...filterSettings(root, env)];
  if (settings.some(([key]) => key.includes('=')))
    throw new Error('git: unsupported content filter name in the repository config');
  return execFileSync('git', [...asArgs(settings), '-C', root, ...args], {
    cwd: NEUTRAL_CWD,
    env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout,
    maxBuffer,
  });
}

/** Environment for a child process that runs git in `dir` itself: the same
 *  settings, as GIT_CONFIG_* variables (git 2.31+). */
export function hardenedGitEnv(dir, env = process.env) {
  const out = baseEnv(env);
  let settings = SETTINGS;
  try {
    settings = [...SETTINGS, ...filterSettings(path.resolve(dir || '.'), out)];
  } catch (_) {
    /* git cannot read this config, so the child's git cannot either */
  }
  const start = Number(out.GIT_CONFIG_COUNT) || 0;
  settings.forEach(([key, value], i) => {
    out[`GIT_CONFIG_KEY_${start + i}`] = key;
    out[`GIT_CONFIG_VALUE_${start + i}`] = value;
  });
  out.GIT_CONFIG_COUNT = String(start + settings.length);
  return out;
}
