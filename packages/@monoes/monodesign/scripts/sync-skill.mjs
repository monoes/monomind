#!/usr/bin/env node
/**
 * sync-skill.mjs — build and deploy the monodesign skill from this package
 * (the source of truth) into the repo's .claude trees:
 *
 *   <repo>/.claude/skills/monodesign/
 *   <repo>/packages/@monomind/cli/.claude/skills/monodesign/
 *
 * What gets written is described in cli/compile-skill.mjs.
 *
 * Usage:  node scripts/sync-skill.mjs [--dry-run]
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileSkill } from '../cli/compile-skill.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(PKG_ROOT, '..', '..', '..');

const DEPLOY_TARGETS = [
  path.join(REPO_ROOT, '.claude', 'skills', 'monodesign'),
  path.join(REPO_ROOT, 'packages', '@monomind', 'cli', '.claude', 'skills', 'monodesign'),
];

const dryRun = process.argv.includes('--dry-run');
const warnings = [];

function log(msg) {
  console.log(`${dryRun ? '[dry-run] ' : ''}${msg}`);
}

const skillSrcPath = path.join(PKG_ROOT, 'skill', 'SKILL.src.md');
if (!fs.existsSync(skillSrcPath)) {
  console.error(`Error: ${skillSrcPath} not found`);
  process.exit(1);
}

for (const target of DEPLOY_TARGETS) {
  // Deploy trees are generated (gitignored) — regenerate only inside a
  // monomind checkout. Outside it (standalone install, prepare hook) skip
  // rather than creating stray directories above the package.
  if (!fs.existsSync(path.dirname(path.dirname(target)))) {
    log(`skip   ${target} (not in a monomind checkout)`);
    continue;
  }
  log(`deploy → ${path.relative(REPO_ROOT, target)}`);
  warnings.push(
    ...compileSkill(target, { dryRun, log, rel: (p) => path.relative(REPO_ROOT, p) }),
  );
}

if (warnings.length > 0) {
  console.warn('\nWarnings:');
  for (const w of [...new Set(warnings)]) console.warn(`  - ${w}`);
}

log(dryRun ? 'dry run complete — no files written' : 'sync complete');
