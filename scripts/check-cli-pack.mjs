#!/usr/bin/env node
/**
 * Assert the @monoes/monomindcli package ships the skills `monomind init`
 * installs.
 *
 * 2.16.2–2.16.4 shipped without the monodesign skill. It now comes from the
 * @monoes/monodesign dependency, which `init` compiles it from
 * (src/init/skill-source.ts), so this check asserts that package ships the
 * sources and the CLI package does not carry a second copy. Every other
 * SKILLS_MAP skill must be in the CLI package.
 *
 * Usage:
 *   node scripts/check-cli-pack.mjs <package-dir>   # npm pack --dry-run listing
 *   node scripts/check-cli-pack.mjs <tarball.tgz>   # an already-packed tarball
 *
 * SKILLS_MAP is read from the built CLI (packages/@monomind/cli/dist).
 */

import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SHARED = join(REPO_ROOT, 'packages/@monomind/cli/dist/src/init/shared.js');

const MONODESIGN_DIR = join(REPO_ROOT, 'packages/@monoes/monodesign');

/** What `init` compiles the monodesign skill from, in @monoes/monodesign. */
export const MONODESIGN_SOURCES = [
  'cli/compile-skill.mjs',
  'cli/engine/detect-antipatterns.mjs',
  'cli/lib/monodesign-config.mjs',
  'skill/SKILL.src.md',
  'skill/scripts/command-metadata.json',
];

/** Package-relative SKILL.md paths that must ship: every named SKILLS_MAP skill but monodesign. */
export function requiredPackFiles(skillsMap) {
  const names = new Set();
  for (const list of Object.values(skillsMap)) {
    for (const name of list) {
      if (name !== 'monodesign' && !name.includes('*')) names.add(name);
    }
  }
  return [...names].sort().map((name) => `.claude/skills/${name}/SKILL.md`);
}

/** Files of a second copy of the monodesign skill in a pack listing. */
export function duplicatedInPack(files) {
  return files.filter((f) => f.replace(/^package\//, '').startsWith('.claude/skills/monodesign/'));
}

/** Required paths absent from a pack listing (tarball entries carry a `package/` prefix). */
export function missingFromPack(files, required) {
  const present = new Set(files.map((f) => f.replace(/^package\//, '')));
  return required.filter((rel) => !present.has(rel));
}

/**
 * Per-package entries of `npm pack --json` output: npm ≤11 prints an array,
 * npm 12 an object keyed by package name.
 */
export function packEntries(json) {
  const parsed = JSON.parse(json);
  return Array.isArray(parsed) ? parsed : Object.values(parsed);
}

/** File list of a package directory (as npm would pack it) or of a tarball. */
function packFileList(target) {
  if (target.endsWith('.tgz')) {
    return execFileSync('tar', ['-tzf', target], { encoding: 'utf8', maxBuffer: 64 << 20 })
      .split('\n')
      .filter(Boolean);
  }
  const out = execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], {
    cwd: target,
    encoding: 'utf8',
    maxBuffer: 64 << 20,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  return packEntries(out)[0].files.map((f) => f.path);
}

async function main(argv) {
  const target = resolve(argv[0] ?? join(REPO_ROOT, 'packages/@monomind/cli'));
  if (!existsSync(SHARED)) {
    console.error(`❌ ${SHARED} is missing — build the CLI first (pnpm -r run build).`);
    return 1;
  }
  const { SKILLS_MAP } = await import(pathToFileURL(SHARED).href);
  const required = requiredPackFiles(SKILLS_MAP);
  const files = packFileList(target);
  const problems = [
    [`would ship without`, missingFromPack(files, required)],
    [`would ship a second copy of`, duplicatedInPack(files)],
    [
      `depends on an @monoes/monodesign that lacks`,
      missingFromPack(packFileList(MONODESIGN_DIR), MONODESIGN_SOURCES),
    ],
  ].filter(([, list]) => list.length > 0);
  if (problems.length > 0) {
    for (const [what, list] of problems) {
      console.error(`❌ ${target} ${what} ${list.length} file(s):`);
      for (const rel of list.slice(0, 20)) console.error(`    ${rel}`);
    }
    return 1;
  }
  console.log(`✓ ${target} ships all ${required.length} required skill files.`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(await main(process.argv.slice(2)));
}
