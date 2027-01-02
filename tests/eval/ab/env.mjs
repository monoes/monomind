// Isolated temp HOME, environment-variable auth (ANTHROPIC_API_KEY /
// CLAUDE_CODE_OAUTH_TOKEN) and model-aware turn/budget defaults for the A/B
// runner (tests/eval/ab/run.mjs). Never touches the real $HOME.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const API_KEY_VAR = ['ANTHROPIC', 'API', 'KEY'].join('_');
const AUTH_TOKEN_VAR = ['ANTHROPIC', 'AUTH', 'TOKEN'].join('_');
const OAUTH_TOKEN_VAR = ['CLAUDE', 'CODE', 'OAUTH', 'TOKEN'].join('_');

/** Ambient variables stripped so host config, proxies or sessions never leak into a run. */
const STRIP_EXACT = new Set([
  'MONOMIND_HOME',
  'CLAUDE_CONFIG_DIR',
  'CODEX_HOME',
  'PNPM_HOME',
  'CARGO_HOME',
  'RUSTUP_HOME',
  API_KEY_VAR,
  'ANTHROPIC_BASE_URL',
  AUTH_TOKEN_VAR,
  OAUTH_TOKEN_VAR,
  'CLAUDECODE',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_SSE_PORT',
  'CLAUDE_CODE_SESSION_ID',
]);

const isStripped = (k) => STRIP_EXACT.has(k) || k.startsWith('MISE_');

/** Strict allowlist kept for model-written code run by the task checker. */
const CHECKER_ALLOW = new Set([
  'PATH',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TERM',
  'TZ',
  'SystemRoot',
  'COMSPEC',
  'PATHEXT',
]);

const isHaiku = (model) => /haiku/i.test(String(model ?? ''));

/**
 * Prepare a throwaway HOME + XDG tree inside `baseDir`, disable mesh autojoin
 * (so `agent exec` never prepends mesh text) and auto-install, and seed
 * `.claude.json` with `hasCompletedOnboarding: true` so Claude Code never
 * stalls on first-run onboarding under an empty temp HOME.
 */
export function createIsolatedHome(baseDir, parentEnv = process.env) {
  const dirs = {
    home: join(baseDir, 'home'),
    cfg: join(baseDir, 'cfg'),
    cache: join(baseDir, 'cache'),
    data: join(baseDir, 'data'),
    state: join(baseDir, 'state'),
    run: join(baseDir, 'run'),
  };
  for (const d of Object.values(dirs)) mkdirSync(d, { recursive: true });
  writeFileSync(join(dirs.home, '.claude.json'), '{"hasCompletedOnboarding":true}\n');

  const env = {};
  for (const [k, v] of Object.entries(parentEnv)) {
    if (v === undefined || isStripped(k)) continue;
    env[k] = v;
  }
  Object.assign(env, {
    HOME: dirs.home,
    XDG_CONFIG_HOME: dirs.cfg,
    XDG_CACHE_HOME: dirs.cache,
    XDG_DATA_HOME: dirs.data,
    XDG_STATE_HOME: dirs.state,
    XDG_RUNTIME_DIR: dirs.run,
    MONOMIND_MESH_AUTOJOIN: '0',
    // A paid run must stop at its cap, not report the overspend afterwards.
    MONOMIND_EXEC_HARD_BUDGET: '1',
    MONOMIND_NO_UPDATE_CHECK: '1',
    MONOMIND_NO_AUTO_INSTALL: '1',
  });
  return { ...dirs, env };
}

/**
 * Create a clean, allowlisted environment with a fresh throwaway HOME/XDG/TMPDIR
 * for running task checkers (which execute model-written code). Never passes
 * credentials, tokens, host config paths, or the real $HOME.
 */
export function createCheckerEnv(baseDir, parentEnv = process.env) {
  const dirs = {
    home: join(baseDir, 'home'),
    cfg: join(baseDir, 'cfg'),
    cache: join(baseDir, 'cache'),
    data: join(baseDir, 'data'),
    state: join(baseDir, 'state'),
    run: join(baseDir, 'run'),
    tmp: join(baseDir, 'tmp'),
  };
  for (const d of Object.values(dirs)) mkdirSync(d, { recursive: true });
  const env = {};
  for (const [k, v] of Object.entries(parentEnv)) {
    if (v === undefined || !CHECKER_ALLOW.has(k)) continue;
    env[k] = v;
  }
  Object.assign(env, {
    HOME: dirs.home,
    XDG_CONFIG_HOME: dirs.cfg,
    XDG_CACHE_HOME: dirs.cache,
    XDG_DATA_HOME: dirs.data,
    XDG_STATE_HOME: dirs.state,
    XDG_RUNTIME_DIR: dirs.run,
    TMPDIR: dirs.tmp,
  });
  return { ...dirs, env };
}

/**
 * Create a per-run CLAUDE_CONFIG_DIR inside `baseDir` so Claude Code writes
 * transcripts for this turn alone (cleanly readable by context/use.ts before cleanup).
 */
export function createRunClaudeConfigDir(baseDir) {
  const dir = join(baseDir, 'claude-cfg');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, '.claude.json'), '{"hasCompletedOnboarding":true}\n');
  return dir;
}

/**
 * Resolve authentication for the agent turn from environment variables or an
 * explicit `--claude-config-dir`. Secrets stay strictly in child-process `env`,
 * never on CLI argv (`--env`) and never in the report JSON.
 *
 * Precedence for Claude: ANTHROPIC_API_KEY > CLAUDE_CODE_OAUTH_TOKEN > claudeConfigDir.
 */
export function resolveAuth(
  parentEnv = process.env,
  { runtime = 'claude', claudeConfigDir, requireAuth = false } = {},
) {
  const keyVal = parentEnv[API_KEY_VAR]?.trim();
  const oauthVal = parentEnv[OAUTH_TOKEN_VAR]?.trim();
  if (keyVal) return { mode: 'api-key', env: { [API_KEY_VAR]: keyVal } };
  if (oauthVal) return { mode: 'oauth-token', env: { [OAUTH_TOKEN_VAR]: oauthVal } };
  if (claudeConfigDir) return { mode: 'config-dir', env: {} };
  if (requireAuth && runtime === 'claude') {
    throw new Error(
      `no Claude auth configured for isolated HOME: set ${API_KEY_VAR} or ${OAUTH_TOKEN_VAR}, or pass --claude-config-dir DIR`,
    );
  }
  return { mode: 'none', env: {} };
}

/**
 * Effective `--max-turns` for a run. Haiku takes more short steps than Sonnet/Opus,
 * so without an explicit `--max-turns` override Haiku gets 1.5x (floor 60).
 */
export function effectiveMaxTurns(taskMaxTurns = 25, { model, maxTurnsOverride } = {}) {
  if (
    typeof maxTurnsOverride === 'number' &&
    Number.isFinite(maxTurnsOverride) &&
    maxTurnsOverride > 0
  )
    return Math.round(maxTurnsOverride);
  const base = Number.isFinite(taskMaxTurns) && taskMaxTurns > 0 ? taskMaxTurns : 25;
  return isHaiku(model) ? Math.max(60, Math.ceil(base * 1.5)) : base;
}

/**
 * Effective per-turn `--budget-usd` cap before clamping to remaining budget.
 * Without `--run-cap-usd`, cheap models like Haiku get a $0.15 floor so 3 x estUsd
 * (~$0.018 at $0.10/$0.50) never cuts off normal multi-turn tool use.
 */
export function effectiveRunCapUsd(estUsd, { model, runCapOverride } = {}) {
  if (typeof runCapOverride === 'number' && Number.isFinite(runCapOverride) && runCapOverride > 0)
    return runCapOverride;
  const scaled = 3 * estUsd;
  return isHaiku(model) ? Math.max(0.15, scaled) : scaled;
}
