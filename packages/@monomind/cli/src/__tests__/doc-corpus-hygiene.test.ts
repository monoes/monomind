/**
 * #901: the document index follows the tree it was built from. A directory
 * ingest forgets deleted files and leaves ignored ones out, `doc gc` clears
 * records from dot directories once, and a search returns each text once,
 * citing a document that is still indexed.
 *
 * Real bridge and store in a temp project, no embedding model.
 */

import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkKnowledgeCorpus, fixKnowledgeCorpus } from '../commands/doctor-memory-checks.js';
import { collectGarbage } from '../knowledge/document-gc.js';
import {
  ingestDirectory,
  ingestDocument,
  listDocuments,
  removeDocument,
  searchKnowledge,
} from '../knowledge/document-pipeline.js';
import { isSweptDocument } from '../knowledge/document-walk.js';
import { bridgeSearchEntries, shutdownBridge } from '../memory/memory-bridge.js';
import { getBackend } from '../memory/memory-bridge-backend.js';
import { rrfFuse } from '../memory/query-router.js';

const ORIGINAL_CWD = process.cwd();
const ENV = ['MONOMIND_GLOBAL_BRAIN_DIR', 'MONOMIND_NO_LOCAL_EMBEDDINGS', 'MONOMIND_CWD'] as const;
const saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
const made: string[] = [];
let work = '';
let root = '';

beforeEach(() => {
  // Real path: process.cwd() is one, and the doctor check compares against it.
  work = realpathSync(mkdtempSync(join(tmpdir(), 'mm-hygiene-')));
  made.push(work);
  root = join(work, 'project');
  mkdirSync(join(root, '.monomind'), { recursive: true });
  process.env.MONOMIND_GLOBAL_BRAIN_DIR = join(work, 'global-brain');
  process.env.MONOMIND_NO_LOCAL_EMBEDDINGS = '1';
  delete process.env.MONOMIND_CWD;
  process.chdir(root);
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

function write(file: string, text: string, base = root): string {
  const full = join(base, file);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, text);
  return full;
}

const sweep = (dir = root, scope = 'shared') => ingestDirectory(dir, scope, { rootDir: root });

const indexed = (dir = root) =>
  listDocuments(root)
    .map((m) => relative(dir, m.filePath).replace(/\\/g, '/'))
    .sort();

const search = (query: string, extra: Record<string, unknown> = {}) =>
  searchKnowledge(query, { rootDir: root, store: 'project', ...extra });

async function storedRows(): Promise<number> {
  const backend = await getBackend();
  return backend.count('knowledge:shared');
}

describe('directory ingest and deleted files', () => {
  it('stops returning a file that is gone from the tree', async () => {
    const gone = write('docs/gone.md', body('zeppelin'));
    write('docs/kept.md', body('submarine'));
    await sweep();
    expect(await search('zeppelin')).toHaveLength(1);

    unlinkSync(gone);
    const result = await sweep();

    expect(result.forgotten).toEqual([gone]);
    expect(existsSync(result.forgottenArchive ?? '')).toBe(true);
    expect(await search('zeppelin')).toEqual([]);
    expect(indexed()).toEqual(['docs/kept.md']);
    // Hidden, not deleted: the rows stay until `doc gc --apply`.
    expect(await storedRows()).toBe(2);
  });

  it('forgets only what lies under the scanned directory', async () => {
    const outside = write('notes/outside.md', body('albatross'));
    const inside = write('docs/inside.md', body('pelican'));
    write('docs/other.md', body('heron'));
    await sweep();
    unlinkSync(outside);
    unlinkSync(inside);

    await sweep(join(root, 'docs'));

    expect(indexed()).toEqual(['docs/other.md', 'notes/outside.md']);
  });

  it('keeps the records of a scanned directory that is completely empty', async () => {
    const only = write('mount/only.md', body('glacier'));
    await sweep(join(root, 'mount'));
    unlinkSync(only);

    const result = await sweep(join(root, 'mount'));

    expect(result.forgotten ?? []).toEqual([]);
    expect(result.forgetSkipped).toMatch(/empty/);
    expect(indexed()).toEqual(['mount/only.md']);
  });

  it('forgets nothing when the scanned directory does not exist', async () => {
    write('docs/a.md', body('lantern'));
    await sweep();
    rmSync(join(root, 'docs'), { recursive: true, force: true });

    const result = await sweep(join(root, 'docs'));

    expect(result.forgotten ?? []).toEqual([]);
    expect(indexed()).toEqual(['docs/a.md']);
  });

  it('leaves another scope alone', async () => {
    const file = write('docs/team.md', body('orchard'));
    write('docs/still.md', body('meadow'));
    await sweep(root, 'team');
    await sweep();
    unlinkSync(file);

    await sweep();

    expect(listDocuments(root, 'team').map((m) => m.filePath)).toContain(file);
    expect(listDocuments(root, 'shared').map((m) => m.filePath)).not.toContain(file);
  });
});

describe('ignore rules', () => {
  const env = () =>
    Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
  const gitInit = () => execFileSync('git', ['init', '-q'], { cwd: root, env: env() });

  it('leaves gitignored files out of a directory ingest', async () => {
    gitInit();
    write('.gitignore', 'private/\n*.draft.md\n');
    write('private/secret.md', body('cobalt'));
    write('docs/plan.draft.md', body('nickel'));
    write('docs/plan.md', body('copper'));

    await sweep();

    expect(indexed()).toEqual(['docs/plan.md']);
  });

  it('reads the .gitignore above a scanned subdirectory', async () => {
    gitInit();
    write('.gitignore', '*.local.md\n/docs/private/\n');
    write('docs/notes.local.md', body('amber'));
    write('docs/private/key.md', body('opal'));
    write('docs/public/page.md', body('jade'));

    await sweep(join(root, 'docs'));

    expect(indexed()).toEqual(['docs/public/page.md']);
  });

  it('takes a gitignored directory that is named as the one to scan', async () => {
    gitInit();
    write('.gitignore', 'scratch/\n');
    write('scratch/idea.md', body('quartz'));

    await sweep(join(root, 'scratch'));

    expect(indexed()).toEqual(['scratch/idea.md']);
  });

  it('lets .monomindignore re-include gitignored files', async () => {
    gitInit();
    write('.gitignore', 'docs/*\n');
    write('.monomindignore', '!docs/plans/**\n');
    write('docs/plans/q1.md', body('basalt'));
    write('docs/tmp.md', body('shale'));

    await sweep();

    expect(indexed()).toEqual(['docs/plans/q1.md']);
  });

  it('honours .monomindignore without git', async () => {
    write(
      '.monomindignore',
      '# kept out\narchive/\n*.tmp.md\n/top.md\nlogs/**/old.md\n!keep.tmp.md\n',
    );
    write('archive/a.md', body('one'));
    write('docs/archive/b.md', body('two'));
    write('docs/x.tmp.md', body('three'));
    write('docs/keep.tmp.md', body('four'));
    write('top.md', body('five'));
    write('docs/top.md', body('six'));
    write('logs/2026/01/old.md', body('seven'));
    write('logs/new.md', body('eight'));

    await sweep();

    expect(indexed()).toEqual(['docs/keep.tmp.md', 'docs/top.md', 'logs/new.md']);
  });

  it('applies the project .monomindignore to a scanned subdirectory', async () => {
    write('.monomindignore', 'docs/internal/\n');
    write('docs/internal/a.md', body('violet'));
    write('docs/b.md', body('indigo'));

    await sweep(join(root, 'docs'));

    expect(indexed()).toEqual(['docs/b.md']);
  });

  it('refuses a single .monomindignore file, saying why', async () => {
    write('.monomindignore', 'private.md\n');
    const file = write('private.md', body('maroon'));

    const result = await ingestDocument(file, 'shared', root);

    expect(result).toMatchObject({ skipped: true, excluded: true });
    expect(result.error).toMatch(/\.monomindignore/);
    expect(indexed()).toEqual([]);
  });

  it('judges a single changed file the way a sweep would', () => {
    gitInit();
    write('.gitignore', 'build-notes/\n');
    write('.monomindignore', 'secret.md\n');
    const swept = (file: string) => isSweptDocument(root, write(file, 'text'));

    expect(swept('docs/a.md')).toBe(true);
    expect(swept('.monodesign/critique.md')).toBe(true);
    expect(swept('.agents/skills/a.md')).toBe(false);
    expect(swept('.kimi-code/a.md')).toBe(false);
    expect(swept('node_modules/x/README.md')).toBe(false);
    expect(swept('GRAPH_REPORT.md')).toBe(false);
    expect(swept('build-notes/a.md')).toBe(false);
    expect(swept('secret.md')).toBe(false);
  });
});

describe('doc gc and records from dot directories', () => {
  const gc = (apply = false) => collectGarbage({ scope: 'shared', rootDir: root, apply });

  async function seed() {
    const generated = write('.agents/skills/guide.md', body('walrus'));
    const design = write('.monodesign/critique.md', body('narwhal'));
    // A capture in the inbox lies outside the project root.
    const inbox = write('.monomind/inbox/1/page.md', body('manatee'), work);
    const normal = write('docs/normal.md', body('dolphin'));
    for (const file of [generated, design, inbox, normal]) {
      await ingestDocument(file, 'shared', root);
    }
    return { generated, design, inbox, normal };
  }

  it('reports them on a dry run and changes nothing', async () => {
    const { generated } = await seed();

    const report = await gc();

    expect(report.dotDirRecords).toEqual([generated]);
    expect(listDocuments(root)).toHaveLength(4);
  });

  it('forgets them on --apply, keeping the files and, until the next gc, the rows', async () => {
    const { generated, design, inbox, normal } = await seed();

    const report = await gc(true);

    expect(report.dotDirRecords).toEqual([generated]);
    expect(existsSync(report.dotDirArchive ?? '')).toBe(true);
    expect(existsSync(generated)).toBe(true);
    expect(listDocuments(root).map((m) => m.filePath)).toEqual([design, inbox, normal]);
    expect(await search('walrus')).toEqual([]);
    expect(await storedRows()).toBe(4);

    await gc(true);
    expect(await storedRows()).toBe(3);
  });

  it('does it once: a file ingested by name afterwards stays', async () => {
    const { generated } = await seed();
    await gc(true);
    await ingestDocument(generated, 'shared', root);

    const report = await gc(true);

    expect(report.dotDirRecords).toEqual([]);
    expect(listDocuments(root).map((m) => m.filePath)).toContain(generated);
  });
});

describe('doctor: generated-tree records', () => {
  const generated = () => write('.agents/skills/guide.md', body('walrus'));

  it('passes on a project with nothing indexed, and creates nothing', async () => {
    const check = await checkKnowledgeCorpus();
    expect(check.status).toBe('pass');
    expect(existsSync(join(root, '.monomind', 'knowledge'))).toBe(false);
    expect(await fixKnowledgeCorpus()).toBeNull();
  });

  it('warns about records from dot directories and says how many', async () => {
    await ingestDocument(generated(), 'shared', root);
    await ingestDocument(write('docs/normal.md', body('dolphin')), 'shared', root);

    const check = await checkKnowledgeCorpus();

    expect(check.name).toBe('Knowledge Corpus');
    expect(check.status).toBe('warn');
    expect(check.message).toContain('1 indexed document in generated trees');
    expect(check.fix).toContain('doctor -c knowledge --fix');
    expect(check.fix).toContain('doc gc --apply');
    expect(listDocuments(root)).toHaveLength(2);
  });

  it('--fix forgets them, reclaims their rows, keeps the files and passes afterwards', async () => {
    const file = generated();
    await ingestDocument(file, 'shared', root);
    const normal = write('docs/normal.md', body('dolphin'));
    await ingestDocument(normal, 'shared', root);

    expect(await fixKnowledgeCorpus()).toBe(true);

    expect(existsSync(file)).toBe(true);
    expect(listDocuments(root).map((m) => m.filePath)).toEqual([normal]);
    expect(await search('walrus')).toEqual([]);
    expect(await storedRows()).toBe(1);
    expect((await checkKnowledgeCorpus()).status).toBe('pass');
    expect(await fixKnowledgeCorpus()).toBeNull();
  });

  it('also covers the global brain', async () => {
    const file = write('.claude/notes.md', body('otter'), process.env.MONOMIND_GLOBAL_BRAIN_DIR);
    await ingestDocument(file, 'global', process.env.MONOMIND_GLOBAL_BRAIN_DIR);

    const check = await checkKnowledgeCorpus();
    expect(check.status).toBe('warn');
    expect(check.message).toContain('global');

    expect(await fixKnowledgeCorpus()).toBe(true);
    expect((await checkKnowledgeCorpus()).status).toBe('pass');
  });
});

describe('citations', () => {
  it('gives a keyword hit its source path and anchor', async () => {
    const file = write('docs/guide.md', body('kestrel'));
    await sweep();

    const [hit] = await search('kestrel');
    const raw = await bridgeSearchEntries({
      query: 'kestrel',
      namespace: 'knowledge:shared',
      rootDir: root,
    });

    expect(hit.method).toBe('keyword');
    expect(hit.filePath).toBe(file);
    expect(hit.anchor).toMatch(/^[0-9a-f]{12}#\d+-\d+$/);
    expect(raw?.results[0].tags).toContain(`src:${file}`);
    expect(raw?.results[0].tags.some((t) => t.startsWith('span:'))).toBe(true);
  });

  it.each(['deleted and swept', 'removed'])(
    'cites an identical copy that is still indexed after the last one is %s',
    async (how) => {
      const first = write('docs/a-original.md', body('osprey'));
      const second = write('docs/b-copy.md', body('osprey'));
      await ingestDocument(first, 'shared', root);
      await ingestDocument(second, 'shared', root);
      if (how === 'removed') await removeDocument(second, 'shared', root);
      else {
        unlinkSync(second);
        await sweep();
      }

      const hits = await search('osprey');
      const raw = await bridgeSearchEntries({
        query: 'osprey',
        namespace: 'knowledge:shared',
        rootDir: root,
      });

      expect(hits.map((h) => h.filePath)).toEqual([first]);
      expect(raw?.results[0].tags.filter((t) => t.startsWith('src:'))).toEqual([`src:${first}`]);
    },
  );

  it('prefers a copy whose file is still there before any sweep', async () => {
    const first = write('docs/a-original.md', body('plover'));
    const second = write('docs/b-copy.md', body('plover'));
    await ingestDocument(first, 'shared', root);
    await ingestDocument(second, 'shared', root);
    unlinkSync(second);

    expect((await search('plover')).map((h) => h.filePath)).toEqual([first]);
  });
});

describe('identical content', () => {
  // Different documents, so different rows, whose second section is the same.
  const shared = `## Torque\n\n${'ibis torque table entry. '.repeat(40)}\n`;
  const doc = (intro: string) => `# Manual\n\n${`${intro} `.repeat(200)}\n\n${shared}`;

  it('returns one hit for a text two stores hold', async () => {
    const file = write('docs/both.md', body('curlew'));
    await ingestDocument(file, 'shared', root);
    await ingestDocument(file, 'global', root);

    const hits = await searchKnowledge('curlew', { rootDir: root, store: 'all' });

    expect(hits).toHaveLength(1);
    expect(hits[0].scope).toBe('shared');
  });

  it('returns one hit for a chunk two documents share', async () => {
    await ingestDocument(write('docs/one.md', doc('alpha filler.')), 'shared', root);
    await ingestDocument(write('docs/two.md', `${doc('alpha filler.')} \n`), 'shared', root);
    expect(await storedRows()).toBeGreaterThan(2);

    const hits = await search('ibis torque table');
    const texts = hits.map((h) => h.text.replace(/\s+/g, ' ').trim());

    expect(texts.length).toBeGreaterThan(0);
    expect(new Set(texts).size).toBe(texts.length);
  });

  it('keeps two chunks that only begin alike', async () => {
    // Longer than the 500 characters a bridge result carries.
    const opening = `# Runbook\n\n${'ibis shared opening words. '.repeat(40)}`;
    await ingestDocument(write('docs/a.md', `${opening}Primary region.\n`), 'shared', root);
    await ingestDocument(write('docs/b.md', `${opening}Fallback region.\n`), 'shared', root);

    expect(await search('ibis shared opening')).toHaveLength(2);
  });

  it('keeps one of a document chunk that two stores return to a fused page', () => {
    const fused = rrfFuse(
      [
        [{ id: 'project', key: 'doc:abc:0' }],
        [
          { id: 'global', key: 'doc:abc:0' },
          { id: 'other', key: 'doc:abc:1' },
        ],
        [
          { id: 'rule-a', key: 'rule' },
          { id: 'rule-b', key: 'rule' },
        ],
      ],
      5,
    );

    expect(fused.map((f) => f.id).sort()).toEqual(['other', 'project', 'rule-a', 'rule-b']);
  });
});
