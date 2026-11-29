/**
 * Identifies the extractor that produced a cached parse: the package version
 * plus a hash of the extractor's own files and grammars. Any change to them
 * invalidates the parse cache without anyone having to remember a constant
 * (#871).
 */
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveWasmPath } from '../parsers/loader.js';

const SELF = fileURLToPath(import.meta.url);
/** `.ts` when running from source, `.js` from the build. */
const EXT = extname(SELF);
const SOURCE_ROOT = join(dirname(SELF), '..');

const memo = new Map<string, string>();

/** The version in this package's manifest; `src/` and `dist/src/` sit at different depths. */
function packageVersion(): string {
  for (let dir = SOURCE_ROOT; dir !== dirname(dir); dir = dirname(dir)) {
    try {
      const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
      if (pkg.name === '@monoes/monograph') return String(pkg.version);
    } catch {
      /* no manifest at this level */
    }
  }
  return 'unknown';
}

function filesIn(dir: string, keep: (name: string) => boolean): string[] {
  try {
    return readdirSync(dir)
      .filter(keep)
      .sort()
      .map((name) => join(dir, name));
  } catch {
    return [];
  }
}

export function extractorFingerprint(): string {
  const wasmDir = resolveWasmPath('');
  const known = memo.get(wasmDir);
  if (known) return known;

  const files = [
    ...filesIn(
      join(SOURCE_ROOT, 'parsers'),
      (name) => name.endsWith(EXT) && !name.endsWith('.d.ts'),
    ),
    ...['pipeline/phases/parse', 'pipeline/phases/variables', 'types'].map((module) =>
      join(SOURCE_ROOT, `${module}${EXT}`),
    ),
    ...filesIn(wasmDir, (name) => name.endsWith('.wasm')),
  ];
  const hash = createHash('sha256');
  for (const file of files) {
    try {
      hash.update(readFileSync(file));
    } catch {
      hash.update(`missing:${file}`);
    }
  }
  const fingerprint = `${packageVersion()}+${hash.digest('hex').slice(0, 16)}`;
  memo.set(wasmDir, fingerprint);
  return fingerprint;
}
