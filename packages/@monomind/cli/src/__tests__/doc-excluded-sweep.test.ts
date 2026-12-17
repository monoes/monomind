/**
 * A document that becomes excluded is forgotten like a deleted one: its record
 * is archived and its text leaves search. A path a user named keeps it, and is
 * refreshed. `.monomindignore` wins over a name.
 *
 * Real bridge, store and git in a temp project, no embedding model.
 */

import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ingestCommand } from '../commands/doc-ingest.js';
import { rememberNamed } from '../knowledge/document-exclusion.js';
import { collectGarbage } from '../knowledge/document-gc.js';
import {
  ingestDirectory,
  ingestDocument,
  listDocuments,
  reconcileIndex,
  searchKnowledge,
} from '../knowledge/document-pipeline.js';
import { shutdownBridge } from '../memory/memory-bridge.js';

const ORIGINAL_CWD = process.cwd();
const ENV = [
  'MONOMIND_GLOBAL_BRAIN_DIR',
  'MONOMIND_NO_LOCAL_EMBEDDINGS',
  'MONOMIND_CWD',
  'MONOMIND_DOC_INGEST_AUTOMATIC',
] as const;
const saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
const made: string[] = [];
let root = '';

const gitEnv = () =>
  Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
const git = (...args: string[]) => execFileSync('git', args, { cwd: root, env: gitEnv() });

beforeEach(() => {
  const work = mkdtempSync(join(realpathSync(tmpdir()), 'mm-excl-'));
  made.push(work);
  root = join(work, 'project');
  mkdirSync(join(root, '.monomind'), { recursive: true });
  process.env.MONOMIND_GLOBAL_BRAIN_DIR = join(work, 'global-brain');
  process.env.MONOMIND_NO_LOCAL_EMBEDDINGS = '1';
  delete process.env.MONOMIND_CWD;
  delete process.env.MONOMIND_DOC_INGEST_AUTOMATIC;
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

function write(file: string, marker: string): string {
  const full = join(root, file);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, body(marker));
  return full;
}

const rules = (file: string, ...lines: string[]) =>
  writeFileSync(join(root, file), `${lines.join('\n')}\n`);

const rel = (file: string) => relative(root, file).replace(/\\/g, '/');
const indexed = () =>
  listDocuments(root)
    .map((m) => rel(m.filePath))
    .sort();
const sweep = (dir = '.') => ingestDirectory(join(root, dir), 'shared', { rootDir: root });
/** What the index serves for a document written with `marker`. */
const served = async (marker: string) =>
  (await searchKnowledge(`${marker} calibration`, { store: 'project', rootDir: root }))
    .filter((hit) => hit.text.includes(marker))
    .map((hit) => rel(hit.filePath));
/** Index a file the way a release that had no ignore rules did. */
const indexAnyway = (file: string) => ingestDocument(join(root, file), 'shared', root);

describe('a directory sweep and newly excluded documents', () => {
  it('forgets them, archived, and leaves the files', async () => {
    write('a.md', 'amber');
    write('b.md', 'jade');
    write('c.md', 'opal');
    await sweep();
    rules('.gitignore', 'b.md');
    rules('.monomindignore', 'c.md');

    const result = await sweep();

    expect(indexed()).toEqual(['a.md']);
    expect(result.excluded?.map((e) => `${rel(e.filePath)} ${e.excludedBy}`).sort()).toEqual([
      'b.md .gitignore',
      'c.md .monomindignore',
    ]);
    expect(readFileSync(result.excludedArchive!, 'utf-8')).toContain('b.md');
    expect(existsSync(join(root, 'b.md'))).toBe(true);
    expect(await served('jade')).toEqual([]);
    expect(await served('opal')).toEqual([]);
  });

  it('forgets documents an earlier release indexed under a gitignored directory', async () => {
    rules('.gitignore', 'private/');
    write('private/roadmap.md', 'onyx');
    write('a.md', 'amber');
    await indexAnyway('private/roadmap.md');

    await sweep();

    expect(indexed()).toEqual(['a.md']);
    expect(await served('onyx')).toEqual([]);
  });

  it('brings a forgotten document back when its directory is named', async () => {
    rules('.gitignore', 'private/');
    write('private/roadmap.md', 'onyx');
    await indexAnyway('private/roadmap.md');
    await sweep();
    rememberNamed(root, 'shared', join(root, 'private'));

    await sweep('private');

    expect(await served('onyx')).toEqual(['private/roadmap.md']);
  });

  it('keeps and refreshes what a user named', async () => {
    rules('.gitignore', 'docs/', 'mine.md');
    write('docs/plan.md', 'onyx');
    write('mine.md', 'ruby');
    await indexAnyway('docs/plan.md');
    await indexAnyway('mine.md');
    rememberNamed(root, 'shared', join(root, 'docs'));
    rememberNamed(root, 'shared', join(root, 'mine.md'));
    write('docs/plan.md', 'topaz');
    write('mine.md', 'coral');
    write('docs/new.md', 'pearl');

    await sweep();

    // A sweep of a parent refreshes what is indexed and takes nothing new there.
    expect(indexed()).toEqual(['docs/plan.md', 'mine.md']);
    expect(await served('topaz')).toEqual(['docs/plan.md']);
    expect(await served('coral')).toEqual(['mine.md']);
    expect(await served('onyx')).toEqual([]);
  });

  it('forgets under a named directory what a narrower rule or .monomindignore names', async () => {
    rules('.gitignore', 'docs/*');
    write('docs/idea.draft.md', 'jade');
    write('docs/secret.md', 'opal');
    write('docs/plan.md', 'onyx');
    rememberNamed(root, 'shared', join(root, 'docs'));
    await sweep('docs');
    rules('.gitignore', 'docs/*', '*.draft.md');
    rules('.monomindignore', 'secret.md');

    await sweep();

    expect(indexed()).toEqual(['docs/plan.md']);
  });

  it('keeps the documents of a directory named in this run', async () => {
    rules('.gitignore', 'private/');
    write('private/roadmap.md', 'onyx');
    await sweep('private');

    await sweep('private');

    expect(indexed()).toEqual(['private/roadmap.md']);
  });
});

describe('reconcile and gc', () => {
  beforeEach(async () => {
    write('a.md', 'amber');
    write('b.md', 'jade');
    await sweep();
    rules('.gitignore', 'b.md');
  });

  it('reconcile reports excluded documents and forgets them on apply', async () => {
    const dry = await reconcileIndex(root, { scope: 'shared' });

    expect(dry.excluded.map((e) => rel(e.filePath))).toEqual(['b.md']);
    expect(dry.removed).toBe(0);
    expect(indexed()).toEqual(['a.md', 'b.md']);

    const applied = await reconcileIndex(root, { scope: 'shared', apply: true });

    expect(applied.removed).toBe(1);
    expect(readFileSync(applied.excludedArchivePath!, 'utf-8')).toContain('b.md');
    expect(indexed()).toEqual(['a.md']);
  });

  it('gc reports them and removes no record', async () => {
    const report = await collectGarbage({ rootDir: root, apply: true });

    expect(report.excludedDocuments.map((e) => rel(e.filePath))).toEqual(['b.md']);
    expect(indexed()).toEqual(['a.md', 'b.md']);
  });
});

describe('an automatic run', () => {
  const run = (...args: string[]) =>
    ingestCommand.action!({ args, flags: { _: [] }, cwd: root, interactive: false });

  it('forgets excluded and renamed files among those it takes', async () => {
    write('README.md', 'amber');
    write('CLAUDE.local.md', 'jade');
    write('old-name.md', 'opal');
    write('docs/plan.md', 'onyx');
    write('src/notes.md', 'ruby');
    for (const f of [
      'README.md',
      'CLAUDE.local.md',
      'old-name.md',
      'docs/plan.md',
      'src/notes.md',
    ]) {
      await indexAnyway(f);
    }
    rules('.gitignore', 'CLAUDE.local.md', 'docs/', 'src/notes.md');
    renameSync(join(root, 'old-name.md'), join(root, 'new-name.md'));
    process.env.MONOMIND_DOC_INGEST_AUTOMATIC = '1';

    await run('README.md', 'new-name.md');

    // src/ is not part of an automatic run, so its record is left to a sweep.
    expect(indexed()).toEqual(['README.md', 'new-name.md', 'src/notes.md']);
  });
});
