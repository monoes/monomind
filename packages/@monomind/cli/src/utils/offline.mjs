/**
 * Shared offline mode switch (`MONOMIND_OFFLINE=1` / `"true"`, or `"offline": true`
 * in project or user config).
 *
 * A `.mjs` module (like `setup-dir.mjs`) so TypeScript CLI code, `.mjs` dashboard
 * routes, `bin/cli.js`, and `scripts/*.mjs` all share one implementation without
 * pulling in heavy dependencies or writing any files.
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { monomindDir } from './setup-dir.mjs';

export const OFFLINE_ENV = 'MONOMIND_OFFLINE';
export const OFFLINE_NOTICE = 'offline mode: monomind makes no network requests of its own';

const MAX_CONFIG_BYTES = 1024 * 1024; // 1 MB

let _cliConfigPath;

/** Record (or clear) the explicit `--config <file>` path for the active CLI run. */
export function setCliConfigPath(filePath) {
  const prev = _cliConfigPath;
  _cliConfigPath = typeof filePath === 'string' && filePath.trim() ? filePath.trim() : undefined;
  return prev;
}

function readOfflineFlagFromFile(filePath) {
  try {
    if (!existsSync(filePath)) return undefined;
    const st = statSync(filePath);
    if (!st.isFile() || st.size > MAX_CONFIG_BYTES) return undefined;
    const parsed = JSON.parse(readFileSync(filePath, 'utf-8'));
    if (parsed && typeof parsed === 'object' && typeof parsed.offline === 'boolean') {
      return parsed.offline;
    }
  } catch {
    // Missing, unreadable, or malformed config — never fail open or throw.
  }
  return undefined;
}

function projectConfigPaths(cwd, env) {
  const paths = [resolve(cwd, 'monomind.config.json'), join(monomindDir(cwd), 'config.json')];
  const envPath = env.MONOMIND_CONFIG?.trim();
  if (envPath) {
    const resolved = resolve(envPath);
    const projectRoot = resolve(cwd);
    if (resolved === projectRoot || resolved.startsWith(projectRoot + sep)) {
      paths.push(resolved);
    }
  }
  return paths;
}

function userConfigPath(env, home) {
  const base = env.MONOMIND_HOME?.trim()
    ? resolve(env.MONOMIND_HOME.trim())
    : join(home || env.HOME || env.USERPROFILE || homedir(), '.monomind');
  return join(base, 'config.json');
}

/**
 * True when monomind should make no outbound network requests of its own.
 *
 * Precedence:
 *  1. `MONOMIND_OFFLINE` env var: `"1"` / `"true"` -> true; `"0"` / `"false"` -> false.
 *  2. `"offline": true` in project config (`monomind.config.json`, `.monomind/config.json`,
 *     or `MONOMIND_CONFIG` within cwd) or user config (`~/.monomind/config.json` /
 *     `$MONOMIND_HOME/config.json`).
 */
export function isOffline(opts = {}) {
  const env = opts.env ?? process.env;
  const raw = env[OFFLINE_ENV]?.trim().toLowerCase();
  if (raw === '1' || raw === 'true') return true;
  if (raw === '0' || raw === 'false') return false;

  const cwd = opts.cwd ?? env.MONOMIND_CWD ?? process.cwd();
  const explicitConfig =
    opts.configPath !== undefined
      ? opts.configPath
      : opts.cwd === undefined
        ? _cliConfigPath
        : undefined;
  if (typeof explicitConfig === 'string' && explicitConfig.trim()) {
    const explicit = readOfflineFlagFromFile(resolve(cwd, explicitConfig.trim()));
    if (explicit === true) return true;
    if (explicit === false) return false;
  }
  for (const candidate of projectConfigPaths(cwd, env)) {
    if (readOfflineFlagFromFile(candidate) === true) return true;
  }
  if (readOfflineFlagFromFile(userConfigPath(env, opts.home)) === true) return true;
  return false;
}

/**
 * True when `url` points to a loopback / localhost address (allowed even in
 * offline mode).
 */
export function isLocalhostUrl(url) {
  if (typeof url !== 'string' || !url.trim()) return false;
  try {
    const parsed = new URL(url.trim());
    const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    return (
      host === 'localhost' ||
      host.endsWith('.localhost') ||
      host === '::1' ||
      host === '0:0:0:0:0:0:0:1' ||
      /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
    );
  } catch {
    return false;
  }
}

/** Clear error text for commands/actions that require the network. */
export function offlineErrorMessage(action) {
  return (
    `Cannot ${action} in offline mode (${OFFLINE_ENV} is set or "offline": true in config). ` +
    `Unset ${OFFLINE_ENV} (or set ${OFFLINE_ENV}=0) to allow network requests.`
  );
}
