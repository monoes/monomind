/**
 * The ignore rules documents are judged by: files git ignores, and files named
 * by a `.monomindignore` (gitignore syntax, in any directory above the file).
 * A `!` pattern there also re-includes a file git ignores. A directory named as
 * the one to ingest is read even when git ignores it. The hooks carry a copy of
 * the `.monomindignore` matcher (.claude/helpers/utils/doc-ignore.cjs).
 *
 * @module v1/cli/knowledge/document-ignore
 */

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

export const IGNORE_FILE = '.monomindignore';

/** `excluded` and `included` come from a `.monomindignore` pattern. */
export type IgnoreVerdict = 'excluded' | 'included' | undefined;

interface Rule {
  base: string;
  pattern: RegExp;
  negated: boolean;
  directoriesOnly: boolean;
}

/** One glob of a gitignore line as a regular expression body. */
function globSource(glob: string): string {
  const parts = /\*\*\/|\/\*\*$|\*\*|\*|\?|\[!?[^\]/]+\]|[^*?[/]+|./g;
  return (glob.match(parts) ?? [])
    .map((t) => {
      if (t === '**/') return '(?:.*/)?';
      if (t === '/**') return '/.*';
      if (t === '**') return '.*';
      if (t === '*') return '[^/]*';
      if (t === '?') return '[^/]';
      if (t.length > 2 && t.startsWith('[')) return t.replace(/^\[!/, '[^');
      return t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    })
    .join('');
}

function parseRule(base: string, line: string): Rule[] {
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
    const pattern = new RegExp(`^${anchored ? '' : '(?:.*/)?'}${globSource(text)}$`);
    return [{ base, pattern, negated, directoriesOnly }];
  } catch {
    return []; // an invalid character range
  }
}

/** The patterns of one ignore file, relative to `base`; none if unreadable. */
function readRules(file: string, base: string): Rule[] {
  try {
    return fs
      .readFileSync(file, 'utf-8')
      .split('\n')
      .flatMap((line) => parseRule(base, line));
  } catch {
    return [];
  }
}

/** The pattern that decides `target`: the last one that matches it. */
function lastMatch(rules: Rule[], target: string, isDirectory: boolean): Rule | undefined {
  let found: Rule | undefined;
  for (const rule of rules) {
    if (rule.directoriesOnly && !isDirectory) continue;
    const relative = path.relative(rule.base, target).split(path.sep).join('/');
    if (relative.startsWith('../')) continue; // outside the pattern's directory
    if (rule.pattern.test(relative)) found = rule;
  }
  return found;
}

/** `/a/b` → `['/', '/a', '/a/b']`. */
function chain(target: string): string[] {
  const dirs = [path.resolve(target)];
  while (path.dirname(dirs[0]) !== dirs[0]) dirs.unshift(path.dirname(dirs[0]));
  return dirs;
}

/** The part of `target`'s chain below `directory`, which contains it. */
const below = (directory: string, target: string): string[] =>
  chain(target).slice(chain(directory).length);

export interface MonomindIgnore {
  verdict(filePath: string, isDirectory?: boolean): IgnoreVerdict;
  /** Whether a `!` pattern could re-include something inside `directory`. */
  mayInclude(directory: string): boolean;
}

/** A matcher that reads each directory's ignore file once. */
export function monomindIgnore(): MonomindIgnore {
  const cache = new Map<string, Rule[]>();
  const rulesIn = (dir: string): Rule[] => {
    let rules = cache.get(dir);
    if (!rules) {
      rules = readRules(path.join(dir, IGNORE_FILE), dir);
      cache.set(dir, rules);
    }
    return rules;
  };

  return {
    verdict(filePath, isDirectory = false) {
      const dirs = chain(filePath);
      const rules: Rule[] = [];
      let result: IgnoreVerdict;
      for (let i = 1; i < dirs.length; i++) {
        rules.push(...rulesIn(dirs[i - 1]));
        const directory = i < dirs.length - 1 || isDirectory;
        const rule = lastMatch(rules, dirs[i], directory);
        if (!rule) continue;
        // Nothing below an excluded directory can be brought back.
        if (!rule.negated) return 'excluded';
        result = 'included';
      }
      return result;
    },
    mayInclude(directory) {
      return chain(directory).some((dir) => rulesIn(dir).some((rule) => rule.negated));
    },
  };
}

/** Run git in `cwd`; undefined when it fails or `cwd` is not in a work tree.
 *  `check-ignore` exits 1 for "none of them", which answers `''`. */
function git(cwd: string, args: string[], input?: string): string | undefined {
  // The caller's repository variables would answer for another repository.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !/^GIT_(DIR|WORK_TREE|INDEX_FILE)$/.test(name)),
  );
  try {
    // core.fsmonitor names a command the scanned repository would have us run.
    return execFileSync('git', ['-C', cwd, '-c', 'core.fsmonitor=false', ...args], {
      encoding: 'utf-8',
      env,
      ...(input === undefined ? {} : { input }),
      maxBuffer: 64 * 1024 * 1024,
      stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'ignore'],
      timeout: 30_000,
    });
  } catch (e) {
    return args[0] === 'check-ignore' && (e as { status?: number }).status === 1 ? '' : undefined;
  }
}

/** Whether git ignores `target`. Tracked files never count as ignored. */
function isGitIgnored(target: string): boolean {
  const resolved = path.resolve(target);
  const args = ['check-ignore', '--', path.basename(resolved)];
  return !!git(path.dirname(resolved), args);
}

/** The nearest directory above `file` that is the top of a work tree. */
function workTreeOf(file: string): string | undefined {
  for (const dir of chain(path.dirname(file)).reverse()) {
    if (fs.existsSync(path.join(dir, '.git'))) return dir;
  }
  return undefined;
}

/** Those of `files` (absolute paths) that git ignores, each asked of the work
 *  tree that holds it. Tracked files never count as ignored. */
export function gitIgnoredFiles(files: string[]): Set<string> {
  const byTree = new Map<string, string[]>();
  for (const file of files) {
    const tree = workTreeOf(file);
    if (!tree) continue;
    const inside = byTree.get(tree);
    if (inside) inside.push(file);
    else byTree.set(tree, [file]);
  }
  const ignored = new Set<string>();
  for (const [tree, inside] of byTree) {
    const input = inside.map((file) => `${path.relative(tree, file)}\0`).join('');
    const listed = git(tree, ['check-ignore', '-z', '--stdin'], input);
    // One path git refuses (beyond a symlink, say) fails the whole batch.
    const found =
      listed === undefined
        ? inside.filter(isGitIgnored)
        : listed
            .split('\0')
            .filter(Boolean)
            .map((entry) => path.join(tree, entry));
    for (const file of found) ignored.add(file);
  }
  return ignored;
}

/** Whether git ignores a path under the directory it was made for. */
export type GitIgnore = (target: string, isDirectory: boolean) => boolean;

/** A file name no pattern spells out. */
const ANY_FILE = '\u0001\u0001';

/**
 * Git's rules for a directory named as the one to ingest, when some of them
 * exclude it: the patterns that exclude it, a directory above it, or its whole
 * contents (`docs/*`) are left out, and every other pattern applies as usual.
 * Undefined when none does, so git can be asked directly.
 */
export function namedDirectoryIgnore(root: string): GitIgnore | undefined {
  const cdup = git(root, ['rev-parse', '--show-cdup']);
  if (cdup === undefined) return undefined;
  const top = path.resolve(root, cdup.trim() || '.');
  if (top === root) return undefined;

  // Lowest precedence first: the user's excludes file, info/exclude, then each
  // .gitignore from the top of the work tree down.
  const configured = git(root, ['config', '--path', '--get', 'core.excludesFile'])?.trim();
  const configHome = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  const userFile = configured
    ? path.resolve(top, configured)
    : path.join(configHome, 'git', 'ignore');
  const infoFile = git(root, ['rev-parse', '--git-path', 'info/exclude'])?.trim();
  const outer = [
    ...readRules(userFile, top),
    ...(infoFile ? readRules(path.resolve(root, infoFile), top) : []),
  ];
  const perDirectory = new Map<string, Rule[]>();
  const rulesIn = (dir: string): Rule[] => {
    let rules = perDirectory.get(dir);
    if (!rules) {
      rules = readRules(path.join(dir, '.gitignore'), dir);
      perDirectory.set(dir, rules);
    }
    return rules;
  };
  const leftOut = new Set<Rule>();
  const excluding = (target: string, isDirectory: boolean): Rule | undefined => {
    const dirs = [top, ...below(top, path.dirname(target))];
    const rules = [...outer, ...dirs.flatMap(rulesIn)].filter((rule) => !leftOut.has(rule));
    const rule = lastMatch(rules, target, isDirectory);
    return rule?.negated ? undefined : rule;
  };

  for (const dir of below(top, root)) {
    for (let rule = excluding(dir, true); rule; rule = excluding(dir, true)) leftOut.add(rule);
  }
  // A pattern for the whole contents matches any file here, not any file
  // anywhere: `*` at the top of the work tree is a general rule and stays.
  const here = path.join(root, ANY_FILE);
  const anywhere = path.join(top, ANY_FILE);
  let rule = excluding(here, false);
  while (rule && !lastMatch([rule], anywhere, false)) {
    leftOut.add(rule);
    rule = excluding(here, false);
  }
  if (leftOut.size === 0) return undefined;

  // Git never ignores a tracked file, nor skips the directories leading to one.
  const tracked = new Set(
    (git(root, ['ls-files', '-z']) ?? '')
      .split('\0')
      .filter(Boolean)
      .flatMap((entry) => below(root, path.resolve(root, entry))),
  );
  return (target, isDirectory) => {
    if (tracked.has(path.resolve(target))) return false;
    const parts = below(root, target);
    return parts.some((p, i) => !!excluding(p, i < parts.length - 1 || isDirectory));
  };
}

/**
 * What git ignores under `directory`, as an ingest of that directory sees it.
 * Nothing outside a work tree.
 */
export function gitIgnoreUnder(directory: string): GitIgnore {
  const root = path.resolve(directory);
  const named = namedDirectoryIgnore(root);
  if (named) return named;
  const listing = ['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory'];
  // Whole ignored directories are listed once.
  const ignored = new Set(
    (git(root, listing) ?? '')
      .split('\0')
      .filter(Boolean)
      .map((entry) => path.resolve(root, entry)),
  );
  return (target) => below(root, target).some((p) => ignored.has(p));
}

/** The same question about one file under `directory`, for a watcher of it. */
export function isIgnoredByGit(directory: string, filePath: string): boolean {
  const named = namedDirectoryIgnore(path.resolve(directory));
  return named ? named(filePath, false) : isGitIgnored(filePath);
}
