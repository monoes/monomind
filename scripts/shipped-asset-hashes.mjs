/**
 * The agent, command and skill half of generate-shipped-helper-hashes.mjs:
 * packages/@monomind/cli/src/init/shipped-asset-hashes-data.ts holds the hash
 * of every content some release shipped, by path under `.claude/`. `init
 * upgrade --add-missing` replaces an installed file only when its content is
 * listed there or recorded in the project's init manifest.
 */

import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const OUT = 'packages/@monomind/cli/src/init/shipped-asset-hashes-data.ts';
/** Trees that have shipped assets, today's first. */
const TREES = [
  '.claude',
  'packages/@monomind/cli/claude-overlay',
  'packages/@monomind/cli/.claude',
  'packages/@monobrain/cli/.claude',
  'packages/@monobrain/mcp/.claude',
];
const KINDS = ['agents', 'commands', 'skills'];

// Same as contentHash in packages/@monomind/cli/src/init/retired-files.ts.
const contentHash = (text) =>
  createHash('sha256').update(text.replace(/\r\n/g, '\n')).digest('hex').slice(0, 16);

/** Path under `.claude/` for a repo path, or null when it is not an asset. */
function assetName(path) {
  const tree = TREES.find((t) => path.startsWith(`${t}/`));
  if (!tree) return null;
  const name = path.slice(tree.length + 1);
  const base = name.slice(name.lastIndexOf('/') + 1);
  const wanted = KINDS.includes(name.split('/')[0]) && name.includes('/');
  return wanted && !base.startsWith('._') && !/\s/.test(name) ? name : null;
}

function listed(root) {
  const hashes = new Map();
  const file = join(root, OUT);
  if (!existsSync(file)) return hashes;
  const body = readFileSync(file, 'utf8').split('SHIPPED_ASSET_HASHES = `')[1]?.split('`')[0] ?? '';
  for (const line of body.split('\n')) {
    const [name, ...list] = line.split(' ');
    if (name) hashes.set(name, new Set(list));
  }
  return hashes;
}

/** Contents of `blobs`, read by one git process. */
function readBlobs(git, blobs) {
  const out = git(['cat-file', '--batch'], { input: `${blobs.join('\n')}\n` });
  const contents = new Map();
  let at = 0;
  while (at < out.length) {
    const eol = out.indexOf(10, at);
    const [id, type, size] = out.toString('utf8', at, eol).split(' ');
    if (type !== 'blob') throw new Error(`git cat-file: ${id} is ${type}`);
    contents.set(id, out.toString('utf8', eol + 1, eol + 1 + Number(size)));
    at = eol + Number(size) + 2;
  }
  return contents;
}

/** Every version in the history of HEAD and the tags, added to `hashes`. */
function addHistory(git, add) {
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
  const blobs = new Map(); // blob id -> Set<name>
  for (const line of log.split('\n')) {
    const [meta, path] = line.split('\t');
    const blob = meta.split(' ')[3];
    const name = path && assetName(path);
    // Symlinks and submodules are not shipped files.
    if (!name || !blob || /^0+$/.test(blob) || !meta.split(' ')[1].startsWith('100')) continue;
    if (!blobs.has(blob)) blobs.set(blob, new Set());
    blobs.get(blob).add(name);
  }
  const contents = readBlobs(git, [...blobs.keys()]);
  for (const [blob, names] of blobs) {
    for (const name of names) add(name, contentHash(contents.get(blob)));
  }
}

/** Files of the monodesign skill, which is compiled (so gitignored) yet ships. */
function compiledSkillFiles(root, dir = '.claude/skills/monodesign') {
  const abs = join(root, dir);
  if (!existsSync(abs)) return [];
  return readdirSync(abs, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory()
      ? compiledSkillFiles(root, `${dir}/${e.name}`)
      : e.isFile()
        ? [`${dir}/${e.name}`]
        : [],
  );
}

/** Write the list, or with `check` report current assets it lacks. Returns
 *  whether it succeeded. */
export function shippedAssetHashes({ root, git, check }) {
  const hashes = listed(root);
  const add = (name, hash) => {
    if (!hashes.has(name)) hashes.set(name, new Set());
    hashes.get(name).add(hash);
  };
  const tracked = git(['ls-files', '-z', '-co', '--exclude-standard', '--', ...TREES.slice(0, 2)])
    .toString('utf8')
    .split('\0');
  const current = [...new Set([...tracked, ...compiledSkillFiles(root)])]
    .filter((path) => assetName(path) && existsSync(join(root, path)))
    .map((path) => [assetName(path), contentHash(readFileSync(join(root, path), 'utf8'))]);

  if (check) {
    const missing = current.filter(([name, hash]) => !hashes.get(name)?.has(hash));
    if (missing.length > 0) {
      console.error(
        `${OUT} lacks the current content of ${missing.length} asset(s), e.g. ${missing
          .slice(0, 5)
          .map(([name]) => name)
          .join(
            ', ',
          )}\nRun \`node scripts/generate-shipped-helper-hashes.mjs\` and commit the result.`,
      );
      return false;
    }
    console.log(`${OUT}: every current agent, command and skill is listed`);
    return true;
  }
  for (const [name, hash] of current) add(name, hash);
  addHistory(git, add);
  const lines = [...hashes.keys()]
    .sort()
    .map((name) => `${name} ${[...hashes.get(name)].sort().join(' ')}`);
  writeFileSync(
    join(root, OUT),
    '// Generated by scripts/generate-shipped-helper-hashes.mjs — do not edit by hand.\n' +
      '// Hashes: first 16 hex chars of sha256 over LF-normalised content.\n\n' +
      '/** Per line: a path under `.claude/`, then the hash of every content some\n' +
      ' *  release shipped there. */\n' +
      `export const SHIPPED_ASSET_HASHES = \`\n${lines.join('\n')}\n\`;\n`,
  );
  console.log(`wrote ${OUT}: ${hashes.size} assets`);
  return true;
}
