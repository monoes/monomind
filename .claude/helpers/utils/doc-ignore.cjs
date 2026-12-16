'use strict';

/**
 * What the hooks leave out of the knowledge they gather on their own: files a
 * `.monomindignore` names, and files git ignores that no user named in a
 * `doc ingest`. The CLI's rules are in knowledge/document-ignore.ts and
 * document-exclusion.ts; a test holds the two `.monomindignore` matchers to the
 * same answers.
 */

const { monomindDir } = require('./setup-dir.cjs');
const childProcess = require('child_process');
const fs = require('fs');
const path = require('path');

const IGNORE_FILE = '.monomindignore';
/** A name no pattern spells out. */
const ANY_FILE = '\u0001\u0001';

// ── .monomindignore (gitignore syntax, in any directory above the file) ──────

function globSource(glob) {
  const parts = /\*\*\/|\/\*\*$|\*\*|\*|\?|\[!?[^\]/]+\]|[^*?[/]+|./g;
  return (glob.match(parts) || []).map(function (t) {
    if (t === '**/') return '(?:.*/)?';
    if (t === '/**') return '/.*';
    if (t === '**') return '.*';
    if (t === '*') return '[^/]*';
    if (t === '?') return '[^/]';
    if (t.length > 2 && t.startsWith('[')) return t.replace(/^\[!/, '[^');
    return t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }).join('');
}

function parseRule(base, line) {
  let text = line.trim();
  if (!text || text.startsWith('#')) return [];
  const negated = text.startsWith('!');
  if (negated) text = text.slice(1);
  if (text.startsWith('\\')) text = text.slice(1);
  const directoriesOnly = text.endsWith('/');
  text = text.replace(/\/+$/, '');
  // A slash anywhere but the end ties the pattern to the file's directory.
  const anchored = text.includes('/');
  text = text.replace(/^\/+/, '');
  if (!text) return [];
  try {
    const pattern = new RegExp('^' + (anchored ? '' : '(?:.*/)?') + globSource(text) + '$');
    return [{ base: base, pattern: pattern, negated: negated, directoriesOnly: directoriesOnly }];
  } catch (_) {
    return []; // an invalid character range
  }
}

function readRules(file, base) {
  try {
    return fs.readFileSync(file, 'utf-8').split('\n').flatMap(function (line) {
      return parseRule(base, line);
    });
  } catch (_) {
    return [];
  }
}

function lastMatch(rules, target, isDirectory) {
  let found;
  for (const rule of rules) {
    if (rule.directoriesOnly && !isDirectory) continue;
    const relative = path.relative(rule.base, target).split(path.sep).join('/');
    if (relative.startsWith('../')) continue;
    if (rule.pattern.test(relative)) found = rule;
  }
  return found;
}

function chain(target) {
  const dirs = [path.resolve(target)];
  while (path.dirname(dirs[0]) !== dirs[0]) dirs.unshift(path.dirname(dirs[0]));
  return dirs;
}

/** 'excluded', 'included' (a `!` pattern) or undefined, reading each ignore
 *  file once. */
function monomindMatcher() {
  const cache = new Map();
  function rulesIn(dir) {
    let rules = cache.get(dir);
    if (!rules) {
      rules = readRules(path.join(dir, IGNORE_FILE), dir);
      cache.set(dir, rules);
    }
    return rules;
  }
  return function verdict(filePath, isDirectory) {
    const dirs = chain(filePath);
    const rules = [];
    let result;
    for (let i = 1; i < dirs.length; i++) {
      rules.push.apply(rules, rulesIn(dirs[i - 1]));
      const rule = lastMatch(rules, dirs[i], i < dirs.length - 1 || !!isDirectory);
      if (!rule) continue;
      // Nothing below an excluded directory can be brought back.
      if (!rule.negated) return 'excluded';
      result = 'included';
    }
    return result;
  };
}

function monomindVerdict(filePath, isDirectory) {
  return monomindMatcher()(filePath, isDirectory);
}

// ── git and named paths ──────────────────────────────────────────────────────

const inWorkTree = (dir) => chain(dir).some((d) => fs.existsSync(path.join(d, '.git')));

/** For each of `paths` (relative to `root`) git ignores: the pattern that does,
 *  as "source:line". Tracked files are never ignored. */
function gitMatches(root, paths) {
  const found = new Map();
  if (paths.length === 0 || !inWorkTree(root)) return found;
  const env = Object.assign({}, process.env);
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  let out;
  try {
    // core.fsmonitor names a command the repository would have us run.
    out = childProcess.execFileSync(
      'git',
      ['-C', root, '-c', 'core.fsmonitor=false', 'check-ignore', '-v', '-z', '--stdin'],
      { input: paths.join('\0') + '\0', encoding: 'utf-8', env: env, timeout: 3000,
        maxBuffer: 16 * 1024 * 1024, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true },
    );
  } catch (e) {
    if (e.status === 1) return found; // none of them
    // One path git refuses (beyond a symlink, say) fails the whole batch.
    if (paths.length > 1 && e.status !== undefined && e.status !== null) {
      for (const p of paths) gitMatches(root, [p]).forEach((v, k) => found.set(k, v));
    }
    return found;
  }
  const fields = out.split('\0');
  for (let i = 0; i + 3 < fields.length; i += 4) {
    if (!fields[i + 2].startsWith('!')) found.set(fields[i + 3], fields[i] + ':' + fields[i + 1]);
  }
  return found;
}

/** The paths users named for the project's `shared` scope. */
function namedPaths(root) {
  const named = new Set();
  try {
    const file = path.join(monomindDir(root), 'knowledge', 'named-paths.jsonl');
    for (const line of fs.readFileSync(file, 'utf-8').split('\n')) {
      try {
        const entry = JSON.parse(line);
        if (entry.scope === 'shared' && typeof entry.path === 'string') named.add(entry.path);
      } catch (_) { /* blank or torn line */ }
    }
  } catch (_) { /* nothing named yet */ }
  return named;
}

/**
 * Of `relatives` (files and directories under `root`), those left out, each with
 * the rule that does: '.monomindignore' always; '.gitignore' unless a user named
 * the path, or a directory holding it whose own exclusion (or that of its whole
 * contents) is what ignores it.
 */
function leftOut(root, relatives) {
  const verdict = monomindMatcher();
  const named = namedPaths(root);
  const result = new Map();
  const asked = [];
  const queries = new Set();
  for (const rel of relatives) {
    const full = path.join(root, rel);
    let isDirectory = false;
    try { isDirectory = fs.statSync(full).isDirectory(); } catch (_) {}
    const v = verdict(full, isDirectory);
    if (v === 'excluded') { result.set(rel, IGNORE_FILE); continue; }
    if (v === 'included' || named.has(full)) continue;
    const holders = chain(path.dirname(full))
      .filter((dir) => named.has(dir) && dir !== root && dir.startsWith(root + path.sep))
      .map((dir) => path.relative(root, dir));
    asked.push({ rel: rel, holders: holders });
    queries.add(rel);
    for (const dir of holders) { queries.add(dir); queries.add(dir + '/' + ANY_FILE); }
    if (holders.length) queries.add(ANY_FILE);
  }
  const matches = gitMatches(root, Array.from(queries));
  for (const { rel, holders } of asked) {
    const rule = matches.get(rel);
    if (!rule) continue;
    const kept = rule !== matches.get(ANY_FILE) && holders.some((dir) =>
      rule === matches.get(dir) || rule === matches.get(dir + '/' + ANY_FILE));
    if (!kept) result.set(rel, '.gitignore');
  }
  return result;
}

module.exports = { IGNORE_FILE, monomindMatcher, monomindVerdict, gitMatches, namedPaths, leftOut };
