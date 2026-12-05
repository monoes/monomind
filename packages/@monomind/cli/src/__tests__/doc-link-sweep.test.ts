/**
 * Directory and automatic ingests take only files whose real path is inside
 * the folder they cover. A link to a folder is not followed; a link to a file
 * is taken only when it leads inside that folder, to a file a sweep would take
 * itself.
 *
 * Real bridge, store and git in a temp project, no embedding model.
 */

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ingestCommand } from '../commands/doc-ingest.js';
import { seedSecondBrain } from '../init/seed-documents.js';
import type { InitResult } from '../init/types.js';
import { ingestDirectory, ingestDocument, listDocuments } from '../knowledge/document-pipeline.js';
import { isSweptDocument, walkDocuments } from '../knowledge/document-walk.js';
import { shutdownBridge } from '../memory/memory-bridge.js';

const posix = process.platform !== 'win32';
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
let outside = '';

const gitEnv = () =>
  Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));

const body = (marker: string) => `# Notes\n\n${`${marker} calibration notes. `.repeat(12)}\n`;

function write(file: string, text = body(file)): string {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
  return file;
}

const inRoot = (rel: string) => join(root, rel);
const rel = (file: string) => relative(root, file).replace(/\\/g, '/');
const indexed = () =>
  listDocuments(root)
    .map((m) => rel(m.filePath))
    .sort();

beforeEach(() => {
  const work = mkdtempSync(join(tmpdir(), 'mm-link-sweep-'));
  made.push(work);
  root = join(work, 'project');
  outside = join(work, 'elsewhere');
  mkdirSync(join(root, '.monomind'), { recursive: true });
  write(join(outside, 'credentials.md'), body('outside'));
  write(join(outside, 'folder', 'notes.md'), body('outside folder'));
  process.env.MONOMIND_GLOBAL_BRAIN_DIR = join(work, 'global-brain');
  process.env.MONOMIND_NO_LOCAL_EMBEDDINGS = '1';
  delete process.env.MONOMIND_CWD;
  delete process.env.MONOMIND_DOC_INGEST_AUTOMATIC;
  process.chdir(root);
  execFileSync('git', ['init', '-q'], { cwd: root, env: gitEnv() });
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

/** A project whose README.md and docs/ are real, with links that lead out. */
function project() {
  write(inRoot('README.md'));
  write(inRoot('docs/plan.md'));
  write(inRoot('documentation/guide.md'));
  symlinkSync(join(outside, 'credentials.md'), inRoot('NOTES.md'));
  symlinkSync(join(outside, 'credentials.md'), inRoot('docs/linked.md'));
  symlinkSync(join(outside, 'folder'), inRoot('docs/away'));
  symlinkSync(inRoot('documentation'), inRoot('docs/near'));
  symlinkSync(inRoot('docs'), inRoot('docs/loop'));
  symlinkSync(inRoot('documentation/guide.md'), inRoot('docs/alias.md'));
}

describe('walkDocuments', () => {
  // reason: creating symlinks needs elevated rights on Windows
  it.skipIf(!posix)('takes a file link inside the bound and no folder link', () => {
    project();
    const left: string[] = [];

    const taken = walkDocuments(inRoot('docs'), undefined, undefined, {
      within: root,
      onSkippedLink: (p) => left.push(rel(p)),
    });

    expect(taken.map(rel).sort()).toEqual(['docs/alias.md', 'docs/plan.md']);
    expect(left.sort()).toEqual(['docs/away', 'docs/linked.md', 'docs/loop', 'docs/near']);
  });

  // reason: creating symlinks needs elevated rights on Windows
  it.skipIf(!posix)('takes nothing below a root that is a link leading outside', () => {
    symlinkSync(outside, inRoot('docs'));

    expect(walkDocuments(inRoot('docs'), undefined, undefined, { within: root })).toEqual([]);
  });

  // reason: creating symlinks needs elevated rights on Windows
  it.skipIf(!posix)('is bounded by the folder it walks when no bound is given', () => {
    project();

    const taken = walkDocuments(inRoot('docs')).map(rel).sort();

    expect(taken).toEqual(['docs/plan.md']);
  });
});

describe('single files', () => {
  // reason: creating symlinks needs elevated rights on Windows
  it.skipIf(!posix)(
    'an automatic ingest leaves out a link that leads outside the project',
    async () => {
      project();

      const r = await ingestDocument(inRoot('NOTES.md'), 'shared', root, undefined, {
        automatic: true,
      });

      expect(r.skipped).toBe(true);
      expect(r.excluded).toBe(true);
      expect(indexed()).toEqual([]);
    },
  );

  // reason: creating symlinks needs elevated rights on Windows
  it.skipIf(!posix)('the dashboard watcher does not take a link that leads outside', () => {
    project();

    expect(isSweptDocument(root, inRoot('NOTES.md'))).toBe(false);
    expect(isSweptDocument(root, inRoot('README.md'))).toBe(true);
  });
});

describe('directory ingest', () => {
  // reason: creating symlinks needs elevated rights on Windows
  it.skipIf(!posix)(
    'an explicit sweep of the project indexes nothing from outside it',
    async () => {
      project();

      await ingestDirectory(root, 'shared', { rootDir: root });

      expect(indexed()).toEqual([
        'README.md',
        'docs/alias.md',
        'docs/plan.md',
        'documentation/guide.md',
      ]);
    },
  );

  // reason: creating symlinks needs elevated rights on Windows
  it.skipIf(!posix)(
    'an automatic sweep of a docs/ link that leads outside takes nothing',
    async () => {
      symlinkSync(outside, inRoot('docs'));

      const r = await ingestDirectory(inRoot('docs'), 'shared', { rootDir: root, automatic: true });

      expect(r.filesProcessed).toBe(0);
      expect(indexed()).toEqual([]);
    },
  );
});

describe('doc ingest', () => {
  const run = (...args: string[]) =>
    ingestCommand.action?.({ args: args.map(inRoot), flags: {}, cwd: root } as never);

  // reason: creating symlinks needs elevated rights on Windows
  it.skipIf(!posix)('the session-start run takes nothing through links that lead out', async () => {
    project();
    process.env.MONOMIND_DOC_INGEST_AUTOMATIC = '1';

    await run('docs', 'NOTES.md', 'README.md');

    expect(indexed()).toEqual(['README.md', 'docs/alias.md', 'docs/plan.md']);
  });

  // reason: creating symlinks needs elevated rights on Windows
  it.skipIf(!posix)('refuses a named link inside the project that leads outside it', async () => {
    project();
    symlinkSync(outside, inRoot('away'));

    const file = await run('NOTES.md');
    const dir = await run('away');

    expect(file?.success).toBe(false);
    expect(dir?.success).toBe(false);
    expect(indexed()).toEqual([]);
  });

  // reason: creating symlinks needs elevated rights on Windows
  it.skipIf(!posix)('takes a named link that stays inside the project', async () => {
    write(inRoot('documentation/guide.md'));
    symlinkSync(inRoot('documentation/guide.md'), inRoot('GUIDE.md'));

    const r = await run('GUIDE.md');

    expect(r?.success).toBe(true);
    expect(indexed()).toEqual(['GUIDE.md']);
  });
});

describe('init seeding', () => {
  const result = (): InitResult =>
    ({ created: { files: [], directories: [] }, skipped: [], warnings: [] }) as never;

  // reason: creating symlinks needs elevated rights on Windows
  it.skipIf(!posix)('seeds nothing through a docs/ or README.md link that leads out', async () => {
    symlinkSync(outside, inRoot('docs'));
    symlinkSync(join(outside, 'credentials.md'), inRoot('README.md'));
    write(inRoot('CONTRIBUTING.md'));

    await seedSecondBrain(root, false, result());

    expect(indexed()).toEqual(['CONTRIBUTING.md']);
  });

  // reason: creating symlinks needs elevated rights on Windows
  it.skipIf(!posix)('a full seed of the project indexes nothing from outside it', async () => {
    project();

    await seedSecondBrain(root, true, result());

    expect(indexed()).not.toContain('NOTES.md');
    expect(indexed()).not.toContain('docs/linked.md');
    expect(indexed().some((f) => f.startsWith('docs/away/'))).toBe(false);
  });
});

describe('links inside the project into places a sweep leaves out', () => {
  /** Folders an automatic run leaves out, each holding a document, and links to them. */
  function hidden() {
    write(inRoot('.gitignore'), 'private/\n');
    write(inRoot('private/diary.md'));
    write(inRoot('.claude/agents/agent.md'));
    write(inRoot('node_modules/pkg/readme.md'));
    write(inRoot('docs/plan.md'));
    symlinkSync(inRoot('private'), inRoot('docs/priv'));
    symlinkSync(inRoot('.claude/agents'), inRoot('docs/agents'));
    symlinkSync(inRoot('node_modules/pkg'), inRoot('docs/deps'));
    symlinkSync(inRoot('private/diary.md'), inRoot('docs/diary.md'));
    symlinkSync(inRoot('.claude/agents/agent.md'), inRoot('docs/agent.md'));
    symlinkSync(inRoot('node_modules/pkg/readme.md'), inRoot('docs/readme.md'));
    symlinkSync(inRoot('private/diary.md'), inRoot('DIARY.md'));
  }

  // reason: creating symlinks needs elevated rights on Windows
  it.skipIf(!posix)('the session-start run takes none of them', async () => {
    hidden();
    process.env.MONOMIND_DOC_INGEST_AUTOMATIC = '1';

    await ingestCommand.action?.({
      args: [inRoot('docs'), inRoot('DIARY.md')],
      flags: {},
      cwd: root,
    } as never);

    expect(indexed()).toEqual(['docs/plan.md']);
  });

  // reason: creating symlinks needs elevated rights on Windows
  it.skipIf(!posix)('the dashboard watcher takes none of them', () => {
    hidden();

    for (const link of ['docs/diary.md', 'docs/agent.md', 'docs/readme.md', 'DIARY.md']) {
      expect(isSweptDocument(root, inRoot(link))).toBe(false);
    }
  });
});
