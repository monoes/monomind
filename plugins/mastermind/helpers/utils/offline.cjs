'use strict';
/**
 * CJS mirror of packages/@monomind/cli/src/utils/offline.mjs for standalone
 * `.claude/helpers/*.cjs` scripts (session-restore-handler.cjs, jev-providers.cjs).
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { monomindDir } = require('./setup-dir.cjs');

const OFFLINE_ENV = 'MONOMIND_OFFLINE';
const MAX_CONFIG_BYTES = 1024 * 1024;

function readOfflineFlagFromFile(filePath) {
  try {
    if (!fs.existsSync(filePath)) return undefined;
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size > MAX_CONFIG_BYTES) return undefined;
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    if (parsed && typeof parsed === 'object' && typeof parsed.offline === 'boolean') {
      return parsed.offline;
    }
  } catch (_) {}
  return undefined;
}

function isOffline(opts) {
  opts = opts || {};
  const env = opts.env || process.env;
  const raw = typeof env[OFFLINE_ENV] === 'string' ? env[OFFLINE_ENV].trim().toLowerCase() : '';
  if (raw === '1' || raw === 'true') return true;
  if (raw === '0' || raw === 'false') return false;

  const cwd = opts.cwd || env.MONOMIND_CWD || process.cwd();
  const candidates = [
    path.resolve(cwd, 'monomind.config.json'),
    path.join(monomindDir(cwd), 'config.json'),
  ];
  const envPath = typeof env.MONOMIND_CONFIG === 'string' ? env.MONOMIND_CONFIG.trim() : '';
  if (envPath) {
    const resolved = path.resolve(envPath);
    const projectRoot = path.resolve(cwd);
    if (resolved === projectRoot || resolved.startsWith(projectRoot + path.sep)) {
      candidates.push(resolved);
    }
  }
  for (let i = 0; i < candidates.length; i++) {
    if (readOfflineFlagFromFile(candidates[i]) === true) return true;
  }

  const homeBase =
    typeof env.MONOMIND_HOME === 'string' && env.MONOMIND_HOME.trim()
      ? path.resolve(env.MONOMIND_HOME.trim())
      : path.join(opts.home || env.HOME || env.USERPROFILE || os.homedir(), '.monomind');
  if (readOfflineFlagFromFile(path.join(homeBase, 'config.json')) === true) return true;

  return false;
}

function isLocalhostUrl(url) {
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
  } catch (_) {
    return false;
  }
}

module.exports = {
  OFFLINE_ENV,
  isOffline,
  isLocalhostUrl,
};
