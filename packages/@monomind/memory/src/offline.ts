/**
 * Offline mode check for @monoes/memory (mirrors @monoes/monomindcli's
 * utils/offline.mjs so standalone memory consumers share the same contract).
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
