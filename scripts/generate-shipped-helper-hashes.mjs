#!/usr/bin/env node

/**
 * Generate .claude/helpers/shipped-hashes.json (#911): the hash of every helper
 * some release shipped, by its name inside the helper tree. `init`, `doctor
 * --fix` and the session-start refresh replace an installed helper only when
 * its content is in this list or recorded in the project's init manifest; any
 * other helper is the user's and is kept.
 *
 * It also writes and checks the same list for agents, commands and skills
 * (shipped-asset-hashes.mjs), which `init upgrade --add-missing` reads.
 *
 *     node scripts/generate-shipped-helper-hashes.mjs          add every
 *         version in the history of HEAD and the tags, plus the working tree
 *     node scripts/generate-shipped-helper-hashes.mjs --check  exit 1 if a
 *         working-tree helper is not listed (the CLI's prepublishOnly runs it,
 *         so a published version is recognised once the next one is out)
 *
 * Entries are only ever added. Then run `pnpm run sync:claude-trees`.
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { shippedAssetHashes } from './shipped-asset-hashes.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = '.claude/helpers/shipped-hashes.json';
/** Helper trees that have shipped, today's first. */
const TREES = [
  '.claude/helpers',
  '.gemini/helpers',
  'packages/@monomind/cli/.claude/helpers',
  'packages/@monobrain/cli/.claude/helpers',
  'packages/@monobrain/mcp/.claude/helpers',
];
/** Generated per project, or this list itself: never installed from a release. */
const SKIPPED = new Set(['shipped-hashes.json', 'skill-registry.json']);

const git = (args, options = {}) =>
  execFileSync('git', args, { cwd: ROOT, maxBuffer: 1 << 28, ...options });

// Same as contentHash in packages/@monomind/cli/src/init/retired-files.ts.
const contentHash = (text) =>
  createHash('sha256').update(text.replace(/\r\n/g, '\n')).digest('hex').slice(0, 16);

/** Name inside its helper tree for a repo path, or null when not listed. */
function helperName(path) {
  const tree = TREES.find((t) => path.startsWith(`${t}/`));
  if (!tree) return null;
  const name = path.slice(tree.length + 1);
  const base = name.slice(name.lastIndexOf('/') + 1);
  return SKIPPED.has(name) || base.startsWith('._') ? null : name;
}

const hashes = new Map(); // helper name -> Set<hash>
function add(name, hash) {
  if (!hashes.has(name)) hashes.set(name, new Set());
  hashes.get(name).add(hash);
}

if (existsSync(join(ROOT, OUT))) {
  const listed = JSON.parse(readFileSync(join(ROOT, OUT), 'utf8'));
  for (const [name, list] of Object.entries(listed)) {
    for (const hash of list.split(' ')) add(name, hash);
  }
}

/** [name, hash] of every helper in the working tree. */
const current = git(['ls-files', '-z', '-co', '--exclude-standard', '--', ...TREES.slice(0, 2)])
  .toString('utf8')
  .split('\0')
  .filter((path) => helperName(path) && existsSync(join(ROOT, path)))
  .map((path) => [helperName(path), contentHash(readFileSync(join(ROOT, path), 'utf8'))]);

const assetsOk = shippedAssetHashes({ root: ROOT, git, check: process.argv.includes('--check') });

if (process.argv.includes('--check')) {
  const missing = current.filter(([name, hash]) => !hashes.get(name)?.has(hash));
  if (missing.length > 0) {
    console.error(
      `${OUT} lacks the current content of: ${missing.map(([name]) => name).join(', ')}\n` +
        'Run `node scripts/generate-shipped-helper-hashes.mjs` and commit the result.',
    );
    process.exit(1);
  }
  console.log(`${OUT}: every current helper is listed`);
  if (!assetsOk) process.exit(1);
} else {
  for (const [name, hash] of current) add(name, hash);
  const log = git([
    'log',
    'HEAD',
    '--tags',
    '--raw',
    '--no-abbrev',
    '--no-renames',
    '--format=',
    '--',
    ...TREES,
  ]).toString('utf8');
  const blobs = new Map(); // blob id -> Set<helper name>
  for (const line of log.split('\n')) {
    const [meta, path] = line.split('\t');
    const blob = meta.split(' ')[3];
    const name = path && helperName(path);
    if (!name || !blob || /^0+$/.test(blob)) continue;
    if (!blobs.has(blob)) blobs.set(blob, new Set());
    blobs.get(blob).add(name);
  }
  for (const [blob, names] of blobs) {
    const hash = contentHash(git(['cat-file', 'blob', blob]).toString('utf8'));
    for (const name of names) add(name, hash);
  }
  const lines = [...hashes.keys()]
    .sort()
    .map((name) => `  ${JSON.stringify(name)}: "${[...hashes.get(name)].sort().join(' ')}"`);
  writeFileSync(join(ROOT, OUT), `{\n${lines.join(',\n')}\n}\n`);
  console.log(`wrote ${OUT}: ${hashes.size} helpers`);
}
