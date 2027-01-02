/**
 * Runtime Node.js N-API compatibility check (#959).
 *
 * `better-sqlite3` 13.x prebuilds require N-API >= 10 (Node 22.14+, 23.6+, 24+)
 * and segfault (exit 139) on runtimes with `Number(process.versions.napi) < 10`.
 */

export const MIN_NAPI_VERSION = 10;
export const MIN_NODE_VERSION = '22.22.0';
export const NODE_ENGINES_RANGE = `>=${MIN_NODE_VERSION}`;
export const NODE_VERSION_FIX = 'nvm install 22.22 && nvm use 22.22';

export interface NodeFloorCheck {
  ok: boolean;
  current: string;
  required: string;
  range: string;
  napi?: number;
}

function versionHasNapi10(version: string): boolean {
  const match = String(version || '')
    .trim()
    .match(/^v?(\d+)\.(\d+)(?:\.(\d+))?/);
  if (!match) return true;
  const major = Number.parseInt(match[1], 10);
  const minor = Number.parseInt(match[2], 10);
  return major > 23 || (major === 23 && minor >= 6) || (major === 22 && minor >= 14);
}

export function checkNodeEngineFloor(
  version?: string,
  napiVersion?: string | number,
): NodeFloorCheck {
  const useRuntime = version === undefined && napiVersion === undefined;
  const current = String(version !== undefined ? version : process.version || '');
  const rawNapi =
    napiVersion !== undefined ? napiVersion : useRuntime ? process.versions?.napi : undefined;
  const parsedNapi = rawNapi !== undefined ? Number(rawNapi) : Number.NaN;
  const ok = Number.isFinite(parsedNapi)
    ? parsedNapi >= MIN_NAPI_VERSION
    : versionHasNapi10(current);
  return {
    ok,
    current,
    required: MIN_NODE_VERSION,
    range: NODE_ENGINES_RANGE,
    napi: Number.isFinite(parsedNapi) ? parsedNapi : undefined,
  };
}
