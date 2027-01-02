/**
 * Runtime Node.js N-API / native SQLite compatibility check (#959).
 *
 * `better-sqlite3` 13.x ships N-API 10 prebuilds that segfault (exit 139) on
 * Node runtimes with `Number(process.versions.napi) < 10` (Node <22.14,
 * 23.0–23.5, 20.x, etc.), while Node 22.14+, 23.6+, and 24+ load it cleanly.
 * Zero-dependency ESM so `bin/cli.js`, `src/ui/*.mjs`, and `src/**` can all
 * import it without pulling in native modules.
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_RANGE = '>=22.22.0';
const DEFAULT_REQUIRED = '22.22.0';
export const MIN_NAPI_VERSION = 10;

function readEnginesRange() {
  try {
    let dir = dirname(fileURLToPath(import.meta.url));
    for (let i = 0; i < 4; i++) {
      const candidate = join(dir, 'package.json');
      if (existsSync(candidate)) {
        const pkg = JSON.parse(readFileSync(candidate, 'utf8'));
        if (
          (pkg.name === '@monoes/monomindcli' || pkg.name === 'monomind') &&
          typeof pkg.engines?.node === 'string'
        ) {
          return pkg.engines.node.trim();
        }
      }
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  } catch {
    /* fall back to default floor */
  }
  return DEFAULT_RANGE;
}

export const NODE_ENGINES_RANGE = readEnginesRange();

export function parseNodeVersion(version) {
  if (typeof version !== 'string') return null;
  const match = version.trim().match(/^v?(\d+)\.(\d+)(?:\.(\d+))?/);
  if (!match) return null;
  return {
    major: Number.parseInt(match[1], 10),
    minor: Number.parseInt(match[2], 10),
    patch: match[3] !== undefined ? Number.parseInt(match[3], 10) : 0,
  };
}

function parseFloorFromRange(range) {
  const match = String(range || DEFAULT_RANGE).match(/>=\s*v?(\d+)\.(\d+)(?:\.(\d+))?/);
  if (!match) return { major: 22, minor: 22, patch: 0, label: DEFAULT_REQUIRED };
  const major = Number.parseInt(match[1], 10);
  const minor = Number.parseInt(match[2], 10);
  const patch = match[3] !== undefined ? Number.parseInt(match[3], 10) : 0;
  return { major, minor, patch, label: `${major}.${minor}.${patch}` };
}

function versionHasNapi10(version) {
  const parsed = parseNodeVersion(version);
  if (!parsed) return true;
  return (
    parsed.major > 23 ||
    (parsed.major === 23 && parsed.minor >= 6) ||
    (parsed.major === 22 && parsed.minor >= 14)
  );
}

const DEFAULT_FLOOR = parseFloorFromRange(NODE_ENGINES_RANGE);
export const MIN_NODE_VERSION = DEFAULT_FLOOR.label;
export const NODE_VERSION_FIX = `nvm install ${DEFAULT_FLOOR.major}.${DEFAULT_FLOOR.minor} && nvm use ${DEFAULT_FLOOR.major}.${DEFAULT_FLOOR.minor}`;

export function checkNodeEngineFloor(version, range = NODE_ENGINES_RANGE, napiVersion) {
  const floor = parseFloorFromRange(range);
  const normalizedRange = `>=${floor.label}`;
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
    required: floor.label,
    range: normalizedRange,
    napi: Number.isFinite(parsedNapi) ? parsedNapi : undefined,
  };
}

export function formatNodeVersionMessage(check, context = '') {
  const floor = parseFloorFromRange(check.range);
  const fix = `nvm install ${floor.major}.${floor.minor} && nvm use ${floor.major}.${floor.minor}`;
  const scope = context ? ` ${context}` : '';
  const napiPart = check.napi !== undefined ? `, Node-API ${check.napi}` : '';
  return `Node.js ${check.range} (Node-API >=${MIN_NAPI_VERSION}) is required${scope} (current: ${check.current}${napiPart}). Upgrade Node.js (e.g. \`${fix}\`).${/^v?23\.[0-5]\./.test(check.current) ? ' Node 23.0 to 23.5 are not supported.' : ''}`;
}

export function assertNodeFloorForNativeSqlite(
  context = 'for better-sqlite3',
  version,
  napiVersion,
) {
  const check = checkNodeEngineFloor(version, NODE_ENGINES_RANGE, napiVersion);
  if (!check.ok) {
    const err = new Error(formatNodeVersionMessage(check, context));
    err.code = 'ERR_NODE_VERSION_UNSUPPORTED';
    throw err;
  }
}

const GLOBAL_VALUE_FLAGS = new Set(['--config', '-c', '--format', '-f']);
const NATIVE_ONLY_COMMANDS = new Set(['monograph', 'kg']);

/**
 * True only for CLI invocations that unconditionally require native
 * `better-sqlite3` with no fallback (excluding `--help`/`-h`/`--version`/`-V`
 * and bare usage commands like `monomind monograph`). Commands that never load
 * the native module — and commands that diagnose (`doctor`), initialize
 * (`init`), or degrade to `sql.js` (`memory`, `doc`, `search`, `org`) — return
 * `false` so they are never refused up front.
 */
export function commandRequiresNativeSqlite(cliArgs) {
  if (!Array.isArray(cliArgs) || cliArgs.length === 0) return false;
  if (
    cliArgs.includes('--help') ||
    cliArgs.includes('-h') ||
    cliArgs.includes('--version') ||
    cliArgs.includes('-V')
  ) {
    return false;
  }
  const positionals = [];
  for (let i = 0; i < cliArgs.length; i++) {
    const arg = cliArgs[i];
    if (arg === '--') break;
    if (arg.startsWith('-')) {
      if (GLOBAL_VALUE_FLAGS.has(arg)) i++;
      continue;
    }
    positionals.push(arg);
    if (positionals.length >= 2) break;
  }
  if (positionals.length < 2) return false;
  return NATIVE_ONLY_COMMANDS.has(positionals[0]);
}
