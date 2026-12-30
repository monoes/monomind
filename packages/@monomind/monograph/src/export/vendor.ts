import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export type MonographVendorAsset = 'vis-network.min.js' | 'sigma.min.js' | 'graphology.umd.min.js';

const MODULE_PATHS: Record<MonographVendorAsset, string> = {
  'vis-network.min.js': 'vis-network/standalone/umd/vis-network.min.js',
  'sigma.min.js': 'sigma/build/sigma.min.js',
  'graphology.umd.min.js': 'graphology-v025/dist/graphology.umd.min.js',
};

const __dirname = dirname(fileURLToPath(import.meta.url));
const cache = new Map<MonographVendorAsset, string>();

/**
 * Loads a shipped browser vendor script from dist/vendor (published package)
 * or falls back to resolving from node_modules when running directly from src/.
 */
export function loadVendorScript(name: MonographVendorAsset): string {
  const cached = cache.get(name);
  if (cached !== undefined) return cached;

  const shippedPath = join(__dirname, '..', '..', 'vendor', name);
  let resolvedPath = existsSync(shippedPath) ? shippedPath : '';
  if (!resolvedPath) {
    const req = createRequire(import.meta.url);
    resolvedPath = req.resolve(MODULE_PATHS[name]);
  }
  const content = readFileSync(resolvedPath, 'utf-8');
  cache.set(name, content);
  return content;
}

/** Escapes any closing script tag before inlining JS into an HTML <script> block. */
export function inlineScript(code: string): string {
  return code.replace(/<\/script/gi, '<\\/script');
}
