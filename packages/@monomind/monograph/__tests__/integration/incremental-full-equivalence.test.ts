/**
 * After any change, an incremental sync plus the deferred global phases must
 * leave what a forced full build of the same files leaves (see
 * helpers/graph-parity.ts for what is compared). The fixture is a copy of this
 * package's own pipeline sources, with a README that names their symbols.
 */
import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  buildAsync,
  buildIncrementalAsync,
  runGlobalPhasesAsync,
} from '../../src/pipeline/orchestrator.js';
import { diffSnapshots, snapshot } from '../helpers/graph-parity.js';

const SOURCE = resolve(dirname(fileURLToPath(import.meta.url)), '../../src');
const root = mkdtempSync(join(tmpdir(), 'mg-full-eq-'));
const base = join(root, 'base');
const quiet = { onProgress: () => {} };
const db = (repo: string) => join(repo, '.monomind', 'monograph.db');

const git = (repo: string, ...args: string[]) =>
  execFileSync('git', ['-C', repo, '-c', 'user.email=t@t', '-c', 'user.name=t', ...args], {
    stdio: 'pipe',
  });
const put = (repo: string, rel: string, content: string) => {
  mkdirSync(dirname(join(repo, rel)), { recursive: true });
  writeFileSync(join(repo, rel), content);
};
const edit = (repo: string, rel: string, change: (source: string) => string) => {
  const before = readFileSync(join(repo, rel), 'utf8');
  const after = change(before);
  if (after === before) throw new Error(`the change to ${rel} did nothing`);
  writeFileSync(join(repo, rel), after);
};
const sources = (repo: string, dir: string) =>
  readdirSync(join(repo, dir))
    .filter((f) => f.endsWith('.ts'))
    .sort()
    .map((f) => join(dir, f));

const AFFECTED = 'pipeline/incremental-affected.ts';
const SCOPE = 'pipeline/index-scope.ts';

const CHANGES: Array<[string, (repo: string) => void]> = [
  ['edit a body', (r) => edit(r, AFFECTED, (s) => s.replace('const BATCH = 100', 'const BATCH = 50'))],
  [
    'add a file that imports others',
    (r) =>
      put(
        r,
        'pipeline/added.ts',
        "import { scopeForOptions } from './index-scope.js';\nexport function addedHere() { return scopeForOptions(true); }\n",
      ),
  ],
  ['delete an imported file', (r) => rmSync(join(r, SCOPE))],
  [
    'rename an imported file',
    (r) => renameSync(join(r, SCOPE), join(r, 'pipeline/index-scope-renamed.ts')),
  ],
  [
    'rename an export used elsewhere',
    (r) => edit(r, SCOPE, (s) => s.replaceAll('scopeForOptions', 'scopeFor')),
  ],
  [
    'move a function to another file',
    (r) => {
      edit(r, SCOPE, (s) =>
        s.replace(/export function scopeForOptions[\s\S]*?\n}\n/, (fn) => {
          put(r, 'pipeline/moved.ts', `import type { IndexScope } from './index-scope.js';\n${fn}`);
          return "export { scopeForOptions } from './moved.js';\n";
        }),
      );
    },
  ],
  [
    'add a tsconfig path alias',
    (r) =>
      put(r, 'tsconfig.json', '{"compilerOptions":{"baseUrl":".","paths":{"@p/*":["pipeline/*"]}}}'),
  ],
  [
    'edit many files, as a branch switch does',
    (r) => {
      for (const rel of sources(r, 'pipeline/phases').slice(0, 30)) {
        edit(r, rel, (s) => `${s}\nexport const switched = 1;\n`);
      }
    },
  ],
  [
    'switch a branch with a few files',
    (r) => {
      git(r, 'checkout', '-q', '-b', 'other');
      rmSync(join(r, 'pipeline/runner.ts'));
      put(r, 'pipeline/other.ts', 'export class Other {}\n');
      edit(r, AFFECTED, (s) => `${s}\nexport const onOtherBranch = 2;\n`);
      git(r, 'add', '-A');
      git(r, 'commit', '-qm', 'other');
      git(r, 'checkout', '-q', 'main');
      git(r, 'checkout', '-q', 'other');
    },
  ],
  [
    'edit a document',
    (r) => edit(r, 'README.md', (s) => `${s}\n## More\n\n\`findAffectedFiles\` again. #parity\n`),
  ],
  [
    'change a base class and its subclass',
    (r) =>
      edit(r, 'pipeline/runner.ts', (s) =>
        s.replace('export class PipelineRunner {', 'export class Base {}\nexport class PipelineRunner extends Base {'),
      ),
  ],
];

beforeAll(async () => {
  for (const dir of ['pipeline', 'storage', 'search']) {
    cpSync(join(SOURCE, dir), join(base, dir), {
      recursive: true,
      filter: (src) => !relative(SOURCE, src).split('/').pop()?.startsWith('._'),
    });
  }
  put(base, 'README.md', '# Notes\n\nSee `findAffectedFiles` and `scopeForOptions`. #graph\n');
  put(base, '.gitignore', '.monomind/\n');
  git(root, 'init', '-q', '-b', 'main', base);
  git(base, 'add', '-A');
  git(base, 'commit', '-qm', 'base');
  await buildAsync(base, quiet);
}, 180_000);

afterAll(() => rmSync(root, { recursive: true, force: true }));

/** What a forced build of a copy of `repo` leaves. */
async function fullBuildOf(repo: string) {
  const copy = `${repo}-full`;
  cpSync(repo, copy, { recursive: true, preserveTimestamps: true });
  rmSync(join(copy, '.monomind'), { recursive: true, force: true });
  await buildAsync(copy, { ...quiet, force: true });
  return snapshot(db(copy));
}

/** Syncs and reports whether the sync was incremental or fell back to a full build. */
async function sync(repo: string): Promise<'incremental' | 'full'> {
  let incremental = false;
  await buildIncrementalAsync(repo, undefined, {
    onProgress: (p) => {
      if (p.message?.startsWith('Incremental sync:')) incremental = true;
    },
  });
  await runGlobalPhasesAsync(repo, quiet);
  // Nothing is left for the next build to redo.
  expect(await buildAsync(repo, quiet)).toMatchObject({ status: 'skipped', reason: 'fresh' });
  return incremental ? 'incremental' : 'full';
}

/** Too much moves for a sync: a config file, or FULL_REBUILD_THRESHOLD files. */
const FALLS_BACK = new Set(['add a tsconfig path alias', 'edit many files, as a branch switch does']);

describe('incremental sync equals a forced full build', () => {
  it.each(CHANGES)('%s', async (name, change) => {
    const repo = join(root, name.replace(/\W+/g, '-'));
    cpSync(base, repo, { recursive: true, preserveTimestamps: true });
    change(repo);
    expect(await sync(repo)).toBe(FALLS_BACK.has(name) ? 'full' : 'incremental');
    expect(existsSync(db(repo))).toBe(true);
    expect(diffSnapshots(await snapshot(db(repo)), await fullBuildOf(repo))).toEqual({});
  }, 180_000);

  it('stays equal over several syncs of one index', async () => {
    const repo = join(root, 'sequence');
    cpSync(base, repo, { recursive: true, preserveTimestamps: true });
    for (const [, change] of [CHANGES[1], CHANGES[0], CHANGES[9], CHANGES[2]]) {
      change(repo);
      await sync(repo);
    }
    expect(diffSnapshots(await snapshot(db(repo)), await fullBuildOf(repo))).toEqual({});
  }, 300_000);
});
