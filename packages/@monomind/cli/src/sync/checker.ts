/**
 * Local vs global monomind version sync checker.
 * Reads .monomind/version (stamped by `monomind init`) and compares to
 * the globally installed monomind package. No network calls — entirely local.
 */

import { monomindDir } from '../utils/setup-dir.mjs';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getInstalledVersion } from '../update/checker.js';

export interface SyncCheckResult {
  localVersion: string | null; // from .monomind/version (null = not yet stamped)
  globalVersion: string | null; // from installed monomind package
  needsSync: boolean;
}

export function checkLocalSync(projectDir = process.cwd()): SyncCheckResult {
  let localVersion: string | null = null;
  try {
    const versionFile = join(monomindDir(projectDir), 'version');
    if (existsSync(versionFile)) {
      localVersion = readFileSync(versionFile, 'utf-8').trim() || null;
    }
  } catch {
    /* pre-v1.17 project or missing .monomind */
  }

  // Try both package names — `monomind` (umbrella) and `@monoes/monomindcli` (scoped CLI)
  const globalVersion =
    getInstalledVersion('monomind') ?? getInstalledVersion('@monoes/monomindcli');

  const needsSync =
    localVersion !== null && globalVersion !== null && localVersion !== globalVersion;

  return { localVersion, globalVersion, needsSync };
}
