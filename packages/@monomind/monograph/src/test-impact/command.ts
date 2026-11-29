// ── The command that runs a selection of tests (#889) ────────────────────────

import { existsSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, join, posix } from 'node:path';

export interface TestCommands {
  /** Shell commands to run from the repository root, first selected test first. */
  commands: string[];
  /** Existing test files no known runner takes. */
  unrunnable: string[];
}

const JS_RUNNERS = {
  vitest: 'vitest run',
  jest: 'jest --runTestsByPath',
  mocha: 'mocha',
  ava: 'ava',
  playwright: 'playwright test',
} as const;

type Runner = keyof typeof JS_RUNNERS | 'node' | 'bun' | 'pytest' | 'go' | 'rspec';

/** What a test file imports says which runner it is written for. */
const IMPORTED: Array<[RegExp, Runner]> = [
  [/['"]node:test['"]/, 'node'],
  [/['"]bun:test['"]/, 'bun'],
  [/['"]@playwright\/test['"]/, 'playwright'],
  [/['"]@jest\/globals['"]/, 'jest'],
  [/(?:from|require\()\s*['"]vitest['"]/, 'vitest'],
  [/(?:from|require\()\s*['"]ava['"]/, 'ava'],
];

const read = (path: string): string => {
  try {
    return readFileSync(path, 'utf-8');
  } catch {
    return '';
  }
};

/** The runner a `package.json` names: in its test script, else its dependencies. */
function declaredRunner(manifest: string): Runner | null {
  let pkg: Record<string, Record<string, string> | undefined>;
  try {
    pkg = JSON.parse(manifest);
  } catch {
    return null;
  }
  const script = pkg.scripts?.test ?? '';
  if (/\bnode\b[^&|;]*\s--test\b/.test(script)) return 'node';
  if (/\bbun test\b/.test(script)) return 'bun';
  const names = Object.keys(JS_RUNNERS) as Array<keyof typeof JS_RUNNERS>;
  const scripted = names.find((n) => new RegExp(`\\b${n}\\b`).test(script));
  if (scripted) return scripted;
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  return names.find((n) => n in deps || (n === 'playwright' && '@playwright/test' in deps)) ?? null;
}

/** The runner of a JavaScript test and the package directory to run it from. */
function javascriptRunner(root: string, file: string): { runner: Runner; dir: string } | null {
  let dir: string | undefined;
  let runner = IMPORTED.find(([pattern]) => pattern.test(read(join(root, file))))?.[1] ?? null;
  for (let at = posix.dirname(file); ; at = posix.dirname(at)) {
    const manifest = join(root, at, 'package.json');
    if (existsSync(manifest)) {
      dir ??= at;
      runner ??= declaredRunner(read(manifest));
    }
    if (at === '.' || (dir !== undefined && runner)) break;
  }
  return runner ? { runner, dir: dir ?? '.' } : null;
}

function runnerOf(root: string, file: string): { runner: Runner; dir: string } | null {
  if (/\.[cm]?[jt]sx?$/.test(file)) return javascriptRunner(root, file);
  if (file.endsWith('.py')) return { runner: 'pytest', dir: '.' };
  if (file.endsWith('_test.go')) return { runner: 'go', dir: '.' };
  if (file.endsWith('_spec.rb')) return { runner: 'rspec', dir: '.' };
  return null;
}

/** One shell word that no tool reads as an option. */
function word(value: string): string {
  const path = value.startsWith('-') ? `./${value}` : value;
  return /^[\w./@+=,-]+$/.test(path) ? path : `'${path.replaceAll("'", "'\\''")}'`;
}

function line(root: string, runner: Runner, files: string[]): string {
  const paths = files.map(word).join(' ');
  if (runner === 'pytest') return `python -m pytest ${paths}`;
  if (runner === 'rspec') return `bundle exec rspec ${paths}`;
  if (runner === 'go') {
    const packages = new Set(files.map((f) => word(`./${posix.dirname(f)}`)));
    return `go test ${[...packages].join(' ')}`;
  }
  if (runner === 'node') return `node --test ${paths}`;
  if (runner === 'bun') return `bun test ${paths}`;
  // Never fetch a runner from the registry.
  const exec = existsSync(join(root, 'pnpm-lock.yaml'))
    ? 'pnpm exec'
    : existsSync(join(root, 'yarn.lock'))
      ? 'yarn'
      : 'npx --no-install';
  return `${exec} ${JS_RUNNERS[runner as keyof typeof JS_RUNNERS]} ${paths}`;
}

/**
 * Commands that run `files` (repository-relative test paths), one for each
 * package and runner. Files that are gone, or outside `root`, are left out.
 */
export function testCommands(root: string, files: string[]): TestCommands {
  const groups = new Map<string, { runner: Runner; dir: string; files: string[] }>();
  const unrunnable: string[] = [];
  for (const file of files) {
    const path = posix.normalize(file);
    if (isAbsolute(path) || path.startsWith('..')) continue;
    try {
      if (!statSync(join(root, path)).isFile()) continue;
    } catch {
      continue;
    }
    const found = runnerOf(root, path);
    if (!found) {
      unrunnable.push(file);
      continue;
    }
    const key = `${found.runner}\0${found.dir}`;
    const group = groups.get(key) ?? { ...found, files: [] };
    group.files.push(found.dir === '.' ? path : posix.relative(found.dir, path));
    groups.set(key, group);
  }
  const commands = [...groups.values()].map(({ runner, dir, files: own }) => {
    const command = line(root, runner, own);
    return dir === '.' ? command : `(cd ${word(dir)} && ${command})`;
  });
  return { commands, unrunnable };
}
