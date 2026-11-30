// ── Which files a configured test runner collects (#889) ─────────────────────
// Read from the runner's configuration as text: the configuration is never run.

import { existsSync, readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import micromatch from 'micromatch';

const VITEST_DEFAULT = ['**/*.{test,spec}.?(c|m)[jt]s?(x)'];
const JEST_DEFAULT = ['**/__tests__/**/*.[jt]s?(x)', '**/?(*.)+(spec|test).[jt]s?(x)'];

const EXTENSIONS = ['ts', 'mts', 'cts', 'js', 'mjs', 'cjs'];
const named = (base: string) => EXTENSIONS.map((extension) => `${base}.${extension}`);
const CONFIGS = [
  ...named('vitest.config').map((file) => ({ file, runner: 'vitest' as const })),
  ...named('jest.config').map((file) => ({ file, runner: 'jest' as const })),
  { file: 'jest.config.json', runner: 'jest' as const },
  ...named('vite.config').map((file) => ({ file, runner: 'vite' as const })),
];

/** Strings, kept, and comments, dropped. */
const STRING_OR_COMMENT =
  /('(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|`(?:\\.|[^`\\])*`)|\/\/[^\n]*|\/\*[\s\S]*?\*\//g;
/** A string, a bracket or a key: what decides where a setting sits. */
const TOKEN = /('(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`)|([{}[\]])|([\w$]+)\s*:/g;

/** A setting up to the bracket opening its list. */
const LIST_SETTING = /^(?:'[^']*'|"[^"]*"|[\w$]+)\s*:\s*\[/;

/** The literal strings of the array opening at `from`; null if it holds anything else. */
function strings(source: string, from: number): string[] | null {
  const item = /\s*(?:(\])|(?:'((?:\\.|[^'\\])*)'|"((?:\\.|[^"\\])*)")\s*,?)/y;
  item.lastIndex = from + 1;
  const found: string[] = [];
  for (let match = item.exec(source); match; match = item.exec(source)) {
    if (match[1]) return found;
    found.push(match[2] ?? match[3] ?? '');
  }
  return null;
}

/**
 * The patterns of the setting `key` of the object that `block` names (of the
 * top object without one): the literal list, `default` when the setting is
 * absent, null when it cannot be told.
 */
export function declaredIncludes(
  config: string,
  key = 'include',
  block: string | null = 'test',
): string[] | 'default' | null {
  const source = config.replace(STRING_OR_COMMENT, (_, text: string | undefined) => text ?? ' ');
  const open: Array<string | null> = [];
  let name: string | null = null;
  let found: string[] | 'default' | null = 'default';
  for (const match of source.matchAll(TOKEN)) {
    const [, string, bracket, setting] = match;
    if (string) {
      // A quoted key, as in JSON.
      const quoted = /^\s*:/.test(source.slice(match.index + string.length));
      name = quoted ? string.slice(1, -1) : null;
      if (!quoted) continue;
    } else if (setting) name = setting;
    else if (bracket === '{' || bracket === '[') {
      open.push(name);
      name = null;
      continue;
    } else {
      open.pop();
      continue;
    }
    const inside = block === null ? open.length === 1 : open.at(-1) === block;
    if (!inside) continue;
    // Inline projects collect by their own patterns.
    if (name === 'projects') return null;
    if (name !== key) continue;
    const opens = LIST_SETTING.exec(source.slice(match.index));
    found = opens ? strings(source, match.index + opens[0].length - 1) : null;
  }
  return found;
}

const read = (path: string): string | null => {
  try {
    return readFileSync(path, 'utf-8');
  } catch {
    return null;
  }
};

/** The patterns the configuration in `directory` collects by; undefined without one. */
function configuredIn(directory: string): string[] | null | undefined {
  for (const { file, runner } of CONFIGS) {
    const path = join(directory, file);
    const source = existsSync(path) ? read(path) : null;
    if (source === null) continue;
    // A vite configuration without a `test` block says nothing about tests.
    if (runner === 'vite' && !/\btest\s*:/.test(source)) continue;
    const jest = runner === 'jest';
    const found = jest ? declaredIncludes(source, 'testMatch', null) : declaredIncludes(source);
    if (found !== 'default') return found;
    return jest ? JEST_DEFAULT : VITEST_DEFAULT;
  }
  return undefined;
}

/**
 * Whether the runner configured nearest above `file` (repository-relative)
 * collects it; null when no configuration says.
 */
export function includeCheck(root: string): (file: string) => boolean | null {
  const known = new Map<string, string[] | null | undefined>();
  return (file) => {
    for (let dir = posix.dirname(file); ; dir = posix.dirname(dir)) {
      if (!known.has(dir)) known.set(dir, configuredIn(join(root, dir)));
      const patterns = known.get(dir);
      if (patterns === null) return null;
      if (patterns) {
        const path = dir === '.' ? file : file.slice(dir.length + 1);
        const own = patterns.map((p) => p.replace(/^<rootDir>\//, '').replace(/^\.\//, ''));
        return micromatch.isMatch(path, own, { dot: true });
      }
      if (dir === '.') return null;
    }
  };
}
