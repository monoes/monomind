/**
 * Runtime Node.js engines-floor check (#959).
 *
 * `better-sqlite3` 13.x prebuilds require N-API 10 and segfault (exit 139) on
 * Node releases below this package's `engines.node` floor (`>=22.22.0`).
 */

const MIN_MAJOR = 22;
const MIN_MINOR = 22;
const MIN_PATCH = 0;

export const MIN_NODE_VERSION = `${MIN_MAJOR}.${MIN_MINOR}.${MIN_PATCH}`;
export const NODE_ENGINES_RANGE = `>=${MIN_NODE_VERSION}`;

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
    major > MIN_MAJOR ||
    (major === MIN_MAJOR && (minor > MIN_MINOR || (minor === MIN_MINOR && patch >= MIN_PATCH)));
  return {
    ok,
    current: String(version),
    required: MIN_NODE_VERSION,
    range: NODE_ENGINES_RANGE,
  };
}
