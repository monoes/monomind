/**
 * What a document sweep leaves out: files git ignores, and files named by a
 * `.monomindignore` (gitignore syntax, in any directory above the file). A `!`
 * pattern there also re-includes a file git ignores.
 *
 * @module v1/cli/knowledge/document-ignore
 */

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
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
      try {
        rules = fs
          .readFileSync(path.join(dir, IGNORE_FILE), 'utf-8')
          .split('\n')
          .flatMap((line) => parseRule(dir, line));
      } catch {
        rules = []; // none here, or unreadable
      }
      cache.set(dir, rules);
    }
    return rules;
  };
  /** `/a/b` → `['/', '/a', '/a/b']`. */
  const chain = (target: string): string[] => {
    const dirs = [path.resolve(target)];
    while (path.dirname(dirs[0]) !== dirs[0]) dirs.unshift(path.dirname(dirs[0]));
    return dirs;
  };

  return {
    verdict(filePath, isDirectory = false) {
      const dirs = chain(filePath);
      const rules: Rule[] = [];
      let result: IgnoreVerdict;
      for (let i = 1; i < dirs.length; i++) {
        rules.push(...rulesIn(dirs[i - 1]));
        const directory = i < dirs.length - 1 || isDirectory;
        let own: IgnoreVerdict;
        // The last matching pattern wins.
        for (const rule of rules) {
          if (rule.directoriesOnly && !directory) continue;
          const relative = path.relative(rule.base, dirs[i]).split(path.sep).join('/');
          if (rule.pattern.test(relative)) own = rule.negated ? 'included' : 'excluded';
        }
        // Nothing below an excluded directory can be brought back.
        if (own === 'excluded') return own;
        result = own ?? result;
      }
      return result;
    },
    mayInclude(directory) {
      return chain(directory).some((dir) => rulesIn(dir).some((rule) => rule.negated));
    },
  };
}

/** Run git in `cwd`; undefined when it fails or `cwd` is not in a work tree. */
function git(cwd: string, args: string[]): string | undefined {
  // The caller's repository variables would answer for another repository.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !/^GIT_(DIR|WORK_TREE|INDEX_FILE)$/.test(name)),
  );
  try {
    // core.fsmonitor names a command the scanned repository would have us run.
    return execFileSync('git', ['-C', cwd, '-c', 'core.fsmonitor=false', ...args], {
      encoding: 'utf-8',
      env,
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 30_000,
    });
  } catch {
    return undefined;
  }
}

/** Whether git ignores `target`. Tracked files never count as ignored. */
export function isGitIgnored(target: string): boolean {
  const resolved = path.resolve(target);
  const args = ['check-ignore', '-q', '--', path.basename(resolved)];
  return git(path.dirname(resolved), args) !== undefined;
}

/**
 * Absolute paths under `directory` that git ignores, whole directories listed
 * once. Empty outside a work tree, and when `directory` is itself ignored:
 * naming it asked for its contents.
 */
export function gitIgnoredUnder(directory: string): Set<string> {
  const root = path.resolve(directory);
  const listing = ['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory'];
  const out = git(root, listing);
  if (!out || isGitIgnored(root)) return new Set();
  return new Set(
    out
      .split('\0')
      .filter(Boolean)
      .map((entry) => path.resolve(root, entry)),
  );
}
