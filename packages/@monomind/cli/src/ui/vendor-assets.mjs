import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fs from './project-fs.mjs';

const { existsSync, readFileSync } = fs;

const MODULE_PATHS = {
  'gsap.min.js': 'gsap/dist/gsap.min.js',
  'sigma.min.js': 'sigma/build/sigma.min.js',
  'graphology.umd.min.js': 'graphology/dist/graphology.umd.min.js',
};

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const cache = new Map();

/**
 * Loads a shipped browser vendor script from dist/src/ui/vendor (published
 * package) or falls back to node_modules when running directly from src/.
 */
export function loadUiVendorScript(name) {
  if (!Object.hasOwn(MODULE_PATHS, name)) {
    throw new Error(`Unknown UI vendor script: ${name}`);
  }
  if (cache.has(name)) return cache.get(name);

  const shippedPath = path.join(__dirname, 'vendor', name);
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
export function safeInlineScript(code) {
  return code.replace(/<\/script/gi, '<\\/script');
}
