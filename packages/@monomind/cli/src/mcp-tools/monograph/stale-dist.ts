/** The `stale-dist` category of `monograph_dead_code`: build output with no source. */

import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

export interface StaleDistFinding {
  package: string;
  staleDirs: string[];
  staleFiles: string[];
  macosResourceForks?: number;
}

export interface StaleDist {
  count: number;
  note: string;
  findings?: StaleDistFinding[];
}

const NOTE =
  'Directories/files in dist/src/ with no corresponding source. Fix: rm -rf dist && npm run build.';

// Scan a single package for stale dist artifacts
function scanPackage(pkgPath: string, pkgName: string): StaleDistFinding | null {
  const pkgDistSrc = join(pkgPath, 'dist', 'src');
  const pkgSrc = join(pkgPath, 'src');
  if (!existsSync(pkgDistSrc) || !existsSync(pkgSrc)) return null;

  const staleDirs: string[] = [];
  const staleFiles: string[] = [];
  let resourceForks = 0;

  try {
    const distDirs = readdirSync(pkgDistSrc, { withFileTypes: true }).filter(
      (d) => d.isDirectory() && !d.name.startsWith('.') && !d.name.startsWith('._'),
    );
    const srcDirs = new Set(
      readdirSync(pkgSrc, { withFileTypes: true })
        .filter((d) => d.isDirectory() && !d.name.startsWith('.'))
        .map((d) => d.name),
    );
    for (const d of distDirs) {
      if (!srcDirs.has(d.name)) staleDirs.push(d.name);
    }
  } catch {
    /* skip */
  }

  try {
    const distFiles = readdirSync(pkgDistSrc).filter(
      (f) => f.endsWith('.js') && !f.startsWith('.') && !f.startsWith('._'),
    );
    for (const f of distFiles) {
      const tsName = f.replace(/\.js$/, '.ts');
      if (!existsSync(join(pkgSrc, tsName))) staleFiles.push(f);
    }
  } catch {
    /* skip */
  }

  // Count macOS resource fork files
  const countRF = (dir: string) => {
    try {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.name.startsWith('._')) resourceForks++;
        else if (entry.isDirectory()) countRF(join(dir, entry.name));
      }
    } catch {
      /* skip */
    }
  };
  countRF(pkgDistSrc);

  if (staleDirs.length === 0 && staleFiles.length === 0 && resourceForks === 0) return null;
  return {
    package: pkgName,
    staleDirs,
    staleFiles,
    ...(resourceForks > 0 ? { macosResourceForks: resourceForks } : {}),
  };
}

const staleCount = (findings: StaleDistFinding[]): number =>
  findings.reduce((s, f) => s + f.staleDirs.length + f.staleFiles.length, 0);

export function findStaleDist(repoPath: string): StaleDist {
  const distSrc = join(repoPath, 'dist', 'src');
  const src = join(repoPath, 'src');

  // Single-package repo
  if (existsSync(distSrc) && existsSync(src)) {
    const finding = scanPackage(repoPath, '.');
    return {
      count: staleCount(finding ? [finding] : []),
      note: NOTE,
      ...(finding ? { findings: [finding] } : {}),
    };
  }

  // Monorepo: scan all packages
  const packagesDir = join(repoPath, 'packages');
  if (!existsSync(packagesDir)) return { count: 0, note: 'No dist/src or packages/ found' };

  const findings: StaleDistFinding[] = [];
  try {
    for (const scope of readdirSync(packagesDir, { withFileTypes: true })) {
      if (!scope.isDirectory()) continue;
      const scopeDir = join(packagesDir, scope.name);
      if (scope.name.startsWith('@')) {
        for (const pkg of readdirSync(scopeDir, { withFileTypes: true })) {
          if (!pkg.isDirectory()) continue;
          const f = scanPackage(join(scopeDir, pkg.name), `${scope.name}/${pkg.name}`);
          if (f) findings.push(f);
        }
      } else {
        const f = scanPackage(scopeDir, scope.name);
        if (f) findings.push(f);
      }
    }
  } catch {
    /* skip */
  }

  return { count: staleCount(findings), note: NOTE, findings };
}
