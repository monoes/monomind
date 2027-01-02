/**
 * Runtime Node.js engines-floor check (#959).
 *
 * `better-sqlite3` 13.x prebuilds require N-API 10 and segfault (exit 139) on
 * Node releases below this package's `engines.node` floor (`>=22.22.0`).
 */

import { MonographError } from './types.js';

export const MIN_NODE_MAJOR = 22;
export const MIN_NODE_MINOR = 22;
export const MIN_NODE_PATCH = 0;
export const MIN_NODE_VERSION = `${MIN_NODE_MAJOR}.${MIN_NODE_MINOR}.${MIN_NODE_PATCH}`;
export const NODE_ENGINES_RANGE = `>=${MIN_NODE_VERSION}`;
export const NODE_VERSION_FIX = `nvm install ${MIN_NODE_MAJOR}.${MIN_NODE_MINOR} && nvm use ${MIN_NODE_MAJOR}.${MIN_NODE_MINOR}`;

export interface NodeFloorCheck {
  ok: boolean;
  current: string;
  required: string;
  range: string;
}

export function checkNodeEngineFloor(version: string = process.version): NodeFloorCheck {
  const match = String(version || '')
    .trim()
    .match(/^v?(\d+)\.(\d+)(?:\.(\d+))?/);
  if (!match) {
    return {
      ok: true,
      current: String(version || ''),
      required: MIN_NODE_VERSION,
      range: NODE_ENGINES_RANGE,
    };
  }
  const major = Number.parseInt(match[1], 10);
  const minor = Number.parseInt(match[2], 10);
  const patch = match[3] !== undefined ? Number.parseInt(match[3], 10) : 0;
  const ok =
    major > MIN_NODE_MAJOR ||
    (major === MIN_NODE_MAJOR &&
      (minor > MIN_NODE_MINOR || (minor === MIN_NODE_MINOR && patch >= MIN_NODE_PATCH)));
  return {
    ok,
    current: String(version),
    required: MIN_NODE_VERSION,
    range: NODE_ENGINES_RANGE,
  };
}

export function assertNodeFloorForSqlite(version: string = process.version): void {
  const check = checkNodeEngineFloor(version);
  if (!check.ok) {
    throw new MonographError(
      `Node.js ${check.range} is required for better-sqlite3 (current: ${check.current}). Upgrade Node.js (e.g. \`${NODE_VERSION_FIX}\`).`,
    );
  }
}
