/**
 * Runtime Node.js engines-floor check (#959).
 *
 * `better-sqlite3` 13.x ships N-API 10 prebuilds that segfault (exit 139) on
 * Node versions below the declared `engines.node` floor (`>=22.22.0`).
 * Zero-dependency ESM so `bin/cli.js`, `bin/mcp-server.js`, `src/ui/*.mjs`,
 * and `src/**` can all import it without pulling in native modules.
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_RANGE = '>=22.22.0';
const DEFAULT_REQUIRED = '22.22.0';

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

const DEFAULT_FLOOR = parseFloorFromRange(NODE_ENGINES_RANGE);
export const MIN_NODE_VERSION = DEFAULT_FLOOR.label;
export const NODE_VERSION_FIX = `nvm install ${DEFAULT_FLOOR.major}.${DEFAULT_FLOOR.minor} && nvm use ${DEFAULT_FLOOR.major}.${DEFAULT_FLOOR.minor}`;

export function checkNodeEngineFloor(version = process.version, range = NODE_ENGINES_RANGE) {
  const floor = parseFloorFromRange(range);
  const parsed = parseNodeVersion(version);
  const normalizedRange = `>=${floor.label}`;
  if (!parsed) {
    return {
      ok: true,
      current: String(version || ''),
      required: floor.label,
      range: normalizedRange,
    };
  }
  const ok =
    parsed.major > floor.major ||
    (parsed.major === floor.major &&
      (parsed.minor > floor.minor ||
        (parsed.minor === floor.minor && parsed.patch >= floor.patch)));
  return {
    ok,
    current: String(version),
    required: floor.label,
    range: normalizedRange,
  };
}

export function formatNodeVersionMessage(check, context = '') {
  const floor = parseFloorFromRange(check.range);
  const fix = `nvm install ${floor.major}.${floor.minor} && nvm use ${floor.major}.${floor.minor}`;
  const scope = context ? ` ${context}` : '';
  return `Node.js ${check.range} is required${scope} (current: ${check.current}). Upgrade Node.js (e.g. \`${fix}\`).`;
}

export function assertNodeFloorForNativeSqlite(
  context = 'for better-sqlite3',
  version = process.version,
) {
  const check = checkNodeEngineFloor(version);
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
