/**
 * #901: naming a directory to ingest is an explicit request. The `.gitignore`
 * rules that exclude that directory, or everything in it, do not apply to it;
 * rules that only match some files below it still do, as do `.monomindignore`
 * and the dot directory exclusions.
 *
 * Real bridge, store and git in a temp project, no embedding model.
 */

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { rememberNamed } from '../knowledge/document-exclusion.js';
import {
  ingestDirectory,
  ingestDocument,
  listDocuments,
  searchKnowledge,
} from '../knowledge/document-pipeline.js';
import { isSweptDocument, walkDocuments } from '../knowledge/document-walk.js';
import { shutdownBridge } from '../memory/memory-bridge.js';

const ORIGINAL_CWD = process.cwd();
const ENV = ['MONOMIND_GLOBAL_BRAIN_DIR', 'MONOMIND_NO_LOCAL_EMBEDDINGS', 'MONOMIND_CWD'] as const;
const saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
const made: string[] = [];
let root = '';

const gitEnv = () =>
  Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
const git = (...args: string[]) => execFileSync('git', args, { cwd: root, env: gitEnv() });

beforeEach(() => {
  const work = mkdtempSync(join(tmpdir(), 'mm-named-'));
  made.push(work);
  root = join(work, 'project');
  mkdirSync(join(root, '.monomind'), { recursive: true });
  process.env.MONOMIND_GLOBAL_BRAIN_DIR = join(work, 'global-brain');
  process.env.MONOMIND_NO_LOCAL_EMBEDDINGS = '1';
  delete process.env.MONOMIND_CWD;
  process.chdir(root);
  git('init', '-q');
});

afterEach(async () => {
  await shutdownBridge();
  process.chdir(ORIGINAL_CWD);
});

afterAll(() => {
  for (const k of ENV) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

const body = (marker: string) => `# Guide\n\n${`${marker} calibration notes. `.repeat(12)}\n`;

function write(file: string, text = body(file)): string {
  const full = join(root, file);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, text);
  return full;
}

const relativeToRoot = (file: string) => relative(root, file).replace(/\\/g, '/');
const taken = (dir: string) => walkDocuments(join(root, dir)).map(relativeToRoot).sort();
const sweep = (dir: string) => ingestDirectory(join(root, dir), 'shared', { rootDir: root });
const indexed = () =>
  listDocuments(root)
    .map((m) => relativeToRoot(m.filePath))
    .sort();

/** The shape of this repository's rules: docs/ is local-only. */
const LOCAL_DOCS = [
  'docs/',
  '!docs/',
  'docs/*',
  '!docs/platforms/',
  '!docs/platforms/*.md',
  '*.draft.md',
  'docs/*/private/',
  '',
].join('\n');

function localDocs() {
  write('.gitignore', LOCAL_DOCS);
  for (const file of [
    'docs/plan.md',
    'docs/plans/q1.md',
    'docs/platforms/page.md',
    'docs/idea.draft.md',
    'docs/plans/private/key.md',
    'docs/.agents/skill.md',
    'docs/node_modules/pkg/readme.md',
    'README.md',
  ]) {
    write(file);
  }
}

describe('a named directory that git ignores', () => {
  it('takes docs/ whose contents are ignored, less what other rules match', () => {
    localDocs();

    expect(taken('docs')).toEqual(['docs/plan.md', 'docs/plans/q1.md', 'docs/platforms/page.md']);
  });

  it('still applies those rules to a sweep of the project root', () => {
    localDocs();

    expect(taken('.')).toEqual(['README.md', 'docs/platforms/page.md']);
  });

  it('refreshes a changed file on the next ingest', async () => {
    localDocs();
    await sweep('docs');
    write('docs/plan.md', body('revised sextant'));

    await sweep('docs');

    const hits = await searchKnowledge('revised sextant', { rootDir: root, store: 'project' });
    expect(hits.map((h) => relativeToRoot(h.filePath))).toEqual(['docs/plan.md']);
    expect(listDocuments(root).find((m) => m.filePath.endsWith('plan.md'))?.version).toBe(2);
  });

  it('takes a directory excluded outright, still matching the files below', () => {
    write('.gitignore', 'scratch/\n*.draft.md\n');
    write('scratch/idea.md');
    write('scratch/deep/more.md');
    write('scratch/idea.draft.md');

    expect(taken('scratch')).toEqual(['scratch/deep/more.md', 'scratch/idea.md']);
  });

  it('takes a directory below an excluded one', () => {
    write('.gitignore', 'third/\n');
    write('third/pkg/docs/a.md');

    expect(taken('third/pkg/docs')).toEqual(['third/pkg/docs/a.md']);
  });

  it('takes a directory that ignores itself with its own .gitignore', () => {
    write('notes/.gitignore', '*\n');
    write('notes/a.md');

    expect(taken('notes')).toEqual(['notes/a.md']);
    expect(taken('.')).toEqual([]);
  });

  it('takes the contents ignored by .git/info/exclude', () => {
    write('.git/info/exclude', 'journal/**\n');
    write('journal/day.md');

    expect(taken('journal')).toEqual(['journal/day.md']);
  });

  it('keeps a general rule that leaves the directory itself in', () => {
    write('.gitignore', '*\n!*/\n!*.md\n');
    write('docs/kept.md');
    write('docs/dropped.txt');

    expect(taken('docs')).toEqual(['docs/kept.md']);
  });

  it('takes a tracked file in a directory another rule excludes', () => {
    localDocs();
    git('add', '-f', 'docs/plans/private/key.md');

    expect(taken('docs')).toContain('docs/plans/private/key.md');
  });

  it('leaves out what .monomindignore names, re-includes included', () => {
    localDocs();
    write('.monomindignore', 'docs/plans/\n!idea.draft.md\n');

    expect(taken('docs')).toEqual(['docs/idea.draft.md', 'docs/plan.md', 'docs/platforms/page.md']);
  });

  it('takes nothing when .monomindignore names the directory', () => {
    localDocs();
    write('.monomindignore', 'docs/\n');

    expect(taken('docs')).toEqual([]);
  });

  it('judges a changed file the same way when the watched root is ignored', () => {
    write('.gitignore', 'sub/*\n*.draft.md\n');
    const watched = join(root, 'sub');

    expect(isSweptDocument(watched, write('sub/a.md'))).toBe(true);
    expect(isSweptDocument(watched, write('sub/a.draft.md'))).toBe(false);
    expect(isSweptDocument(root, write('sub/b.md'))).toBe(false);
  });
});

describe('the deleted-file sweep and ignored files', () => {
  async function seeded() {
    localDocs();
    // What `doc ingest docs` and `doc ingest docs/idea.draft.md` record.
    rememberNamed(root, 'shared', join(root, 'docs'));
    rememberNamed(root, 'shared', join(root, 'docs/idea.draft.md'));
    await sweep('docs');
    // Indexed by name, though a rule below docs/ matches it.
    await ingestDocument(join(root, 'docs/idea.draft.md'), 'shared', root);
    await ingestDocument(join(root, 'docs/platforms/page.md'), 'shared', root);
    // Excluded after it was indexed.
    write('.monomindignore', 'docs/platforms/\n');
  }
  // .monomindignore wins over a name: docs/platforms/ is forgotten.
  const all = ['docs/idea.draft.md', 'docs/plan.md', 'docs/plans/q1.md'];

  it('forgets only the file that is gone from a named ignored directory', async () => {
    await seeded();
    unlinkSync(join(root, 'docs/plan.md'));

    const result = await sweep('docs');

    expect(result.forgotten?.map(relativeToRoot)).toEqual(['docs/plan.md']);
    expect(result.excluded?.map((e) => relativeToRoot(e.filePath))).toEqual([
      'docs/platforms/page.md',
    ]);
    expect(indexed()).toEqual(all.filter((f) => f !== 'docs/plan.md'));
  });

  it('keeps ignored files when the project root is swept', async () => {
    await seeded();

    const result = await sweep('.');

    expect(result.forgotten ?? []).toEqual([]);
    expect(indexed()).toEqual(['README.md', ...all]);
  });
});
