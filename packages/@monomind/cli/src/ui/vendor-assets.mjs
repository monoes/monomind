import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fs from './project-fs.mjs';

const { existsSync, readFileSync } = fs;

const MODULE_ASSETS = {
  'gsap.min.js': { pkg: 'gsap', file: 'dist/gsap.min.js' },
  'sigma.min.js': { pkg: 'sigma', file: 'build/sigma.min.js' },
  'graphology.umd.min.js': { pkg: 'graphology', file: 'dist/graphology.umd.min.js' },
};

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const cache = new Map();

function resolvePkgRoot(req, pkgName) {
  try {
    return path.dirname(req.resolve(`${pkgName}/package.json`));
  } catch (err) {
    if (err?.code !== 'ERR_PACKAGE_PATH_NOT_EXPORTED') throw err;
    let dir = path.dirname(req.resolve(pkgName));
    while (true) {
      const candidate = path.join(dir, 'package.json');
      if (existsSync(candidate)) {
        const pkg = JSON.parse(readFileSync(candidate, 'utf-8'));
        if (typeof pkg.name === 'string' && pkg.name.length > 0) return dir;
      }
      const parent = path.dirname(dir);
      if (parent === dir) throw err;
      dir = parent;
    }
  }
}

/**
 * Loads a shipped browser vendor script from dist/src/ui/vendor (published
 * package) or falls back to node_modules when running directly from src/.
 */
export function loadUiVendorScript(name) {
  if (!Object.hasOwn(MODULE_ASSETS, name)) {
    throw new Error(`Unknown UI vendor script: ${name}`);
  }
  if (cache.has(name)) return cache.get(name);

  const shippedPath = path.join(__dirname, 'vendor', name);
  let resolvedPath = existsSync(shippedPath) ? shippedPath : '';
  if (!resolvedPath) {
    const req = createRequire(import.meta.url);
    const { pkg, file } = MODULE_ASSETS[name];
    resolvedPath = path.join(resolvePkgRoot(req, pkg), file);
  }
  const content = readFileSync(resolvedPath, 'utf-8');
  cache.set(name, content);
  return content;
}

/** Escapes any closing script tag before inlining JS into an HTML <script> block. */
export function safeInlineScript(code) {
  return code.replace(/<\/script/gi, '<\\/script');
}
