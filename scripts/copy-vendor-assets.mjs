#!/usr/bin/env node
/**
 * Copies pinned browser UMD bundles and their license files from installed npm
 * devDependencies into each package's dist/ vendor directory so published
 * tarballs ship them without committing large copies to git.
 *
 * Usage:
 *   node scripts/copy-vendor-assets.mjs monograph
 *   node scripts/copy-vendor-assets.mjs cli
 */
import { cpSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const target = process.argv[2];

export function pkgRoot(req, pkgName) {
  try {
    return dirname(req.resolve(`${pkgName}/package.json`));
  } catch (err) {
    if (err?.code !== 'ERR_PACKAGE_PATH_NOT_EXPORTED') throw err;
    let dir = dirname(req.resolve(pkgName));
    while (true) {
      const candidate = join(dir, 'package.json');
      if (existsSync(candidate)) {
        const pkg = JSON.parse(readFileSync(candidate, 'utf8'));
        if (typeof pkg.name === 'string' && pkg.name.length > 0) return dir;
      }
      const parent = dirname(dir);
      if (parent === dir) throw err;
      dir = parent;
    }
  }
}

function copyFile(src, dest) {
  if (!existsSync(src)) {
    throw new Error(`copy-vendor-assets: missing source file ${src}`);
  }
  mkdirSync(dirname(dest), { recursive: true });
  cpSync(src, dest);
}

function writeGsapLicense(gsapDir, dest) {
  const pkg = JSON.parse(readFileSync(join(gsapDir, 'package.json'), 'utf8'));
  const readme = readFileSync(join(gsapDir, 'README.md'), 'utf8');
  const match = /### License[\s\S]*$/m.exec(readme);
  const body = match ? match[0].trim() : `License: ${pkg.license || 'GSAP Standard License'}`;
  const text = `GSAP ${pkg.version}\nLicense: ${pkg.license}\n\n${body}\n`;
  mkdirSync(dirname(dest), { recursive: true });
  writeFileSync(dest, text, 'utf8');
}

if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  if (target === 'monograph') {
    const dir = join(REPO_ROOT, 'packages/@monomind/monograph');
    const req = createRequire(join(dir, 'package.json'));
    const out = join(dir, 'dist/vendor');

    const visDir = pkgRoot(req, 'vis-network');
    copyFile(join(visDir, 'standalone/umd/vis-network.min.js'), join(out, 'vis-network.min.js'));
    copyFile(join(visDir, 'LICENSE-APACHE-2.0'), join(out, 'vis-network.LICENSE-APACHE-2.0'));
    copyFile(join(visDir, 'LICENSE-MIT'), join(out, 'vis-network.LICENSE-MIT'));

    const sigmaDir = pkgRoot(req, 'sigma');
    copyFile(join(sigmaDir, 'build/sigma.min.js'), join(out, 'sigma.min.js'));
    copyFile(join(sigmaDir, 'LICENSE.txt'), join(out, 'sigma.LICENSE.txt'));

    const graphologyDir = pkgRoot(req, 'graphology-v025');
    copyFile(join(graphologyDir, 'dist/graphology.umd.min.js'), join(out, 'graphology.umd.min.js'));
    copyFile(join(graphologyDir, 'LICENSE.txt'), join(out, 'graphology.LICENSE.txt'));

    copyFile(join(dir, 'src/web/ui/index.html'), join(dir, 'dist/src/web/ui/index.html'));
  } else if (target === 'cli') {
    const dir = join(REPO_ROOT, 'packages/@monomind/cli');
    const req = createRequire(join(dir, 'package.json'));
    const out = join(dir, 'dist/src/ui/vendor');

    const gsapDir = pkgRoot(req, 'gsap');
    copyFile(join(gsapDir, 'dist/gsap.min.js'), join(out, 'gsap.min.js'));
    writeGsapLicense(gsapDir, join(out, 'gsap.LICENSE.txt'));

    const sigmaDir = pkgRoot(req, 'sigma');
    copyFile(join(sigmaDir, 'build/sigma.min.js'), join(out, 'sigma.min.js'));
    copyFile(join(sigmaDir, 'LICENSE.txt'), join(out, 'sigma.LICENSE.txt'));

    const graphologyDir = pkgRoot(req, 'graphology');
    copyFile(join(graphologyDir, 'dist/graphology.umd.min.js'), join(out, 'graphology.umd.min.js'));
    copyFile(join(graphologyDir, 'LICENSE.txt'), join(out, 'graphology.LICENSE.txt'));
  } else {
    console.error('Usage: node scripts/copy-vendor-assets.mjs <monograph|cli>');
    process.exit(1);
  }
}
