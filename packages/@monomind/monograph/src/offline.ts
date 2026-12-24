/**
 * Offline mode check for @monoes/monograph (mirrors @monoes/monomindcli's
 * utils/offline.mjs so standalone monograph consumers share the same contract).
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { monomindDir } from './setup-dir.js';

export const OFFLINE_ENV = 'MONOMIND_OFFLINE';
const MAX_CONFIG_BYTES = 1024 * 1024;

export interface OfflineCheckOptions {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  home?: string;
}

function readOfflineFlagFromFile(filePath: string): boolean | undefined {
  try {
    if (!existsSync(filePath)) return undefined;
    const st = statSync(filePath);
    if (!st.isFile() || st.size > MAX_CONFIG_BYTES) return undefined;
    const parsed = JSON.parse(readFileSync(filePath, 'utf-8')) as { offline?: unknown };
    if (parsed && typeof parsed === 'object' && typeof parsed.offline === 'boolean') {
      return parsed.offline;
    }
  } catch {
    // ignore unreadable/malformed config
  }
  return undefined;
}

export function isOffline(opts: OfflineCheckOptions = {}): boolean {
  const env = opts.env ?? process.env;
  const raw = env[OFFLINE_ENV]?.trim().toLowerCase();
  if (raw === '1' || raw === 'true') return true;
  if (raw === '0' || raw === 'false') return false;

  const cwd = opts.cwd ?? env.MONOMIND_CWD ?? process.cwd();
  const candidates = [resolve(cwd, 'monomind.config.json'), join(monomindDir(cwd), 'config.json')];
  const envPath = env.MONOMIND_CONFIG?.trim();
  if (envPath) {
    const resolved = resolve(envPath);
    const projectRoot = resolve(cwd);
    if (resolved === projectRoot || resolved.startsWith(projectRoot + sep)) {
      candidates.push(resolved);
    }
  }
  for (const candidate of candidates) {
    if (readOfflineFlagFromFile(candidate) === true) return true;
  }

  const homeBase = env.MONOMIND_HOME?.trim()
    ? resolve(env.MONOMIND_HOME.trim())
    : join(opts.home || env.HOME || env.USERPROFILE || homedir(), '.monomind');
  return readOfflineFlagFromFile(join(homeBase, 'config.json')) === true;
}

export function isLocalhostUrl(url: string): boolean {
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

export function offlineErrorMessage(action: string): string {
  return (
    `Cannot ${action} in offline mode (${OFFLINE_ENV} is set or "offline": true in config). ` +
    `Unset ${OFFLINE_ENV} (or set ${OFFLINE_ENV}=0) to allow network requests.`
  );
}
