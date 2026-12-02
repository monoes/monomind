// `doc export` / `doc import` against OKF v0.3 (#910): the exported bundle
// validates, round-trips with unknown keys intact, old bundles still import,
// concepts that are not current stay out of search, and neither direction
// reaches outside the bundle directory. Real store in keyword mode; every
// directory is under the throwaway test HOME, which the test run removes.

import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  exportToOKF,
  importFromOKF,
  ingestDocument,
  listDocuments,
  searchKnowledge,
} from '../knowledge/document-pipeline.js';
import { contentHash } from '../knowledge/document-store.js';
import { shutdownBridge } from '../memory/memory-bridge.js';
import { validateOkfBundle } from './okf-validator.js';

const ENV = ['MONOMIND_CWD', 'MONOMIND_GLOBAL_BRAIN_DIR', 'MONOMIND_NO_LOCAL_EMBEDDINGS'] as const;
const prior = ENV.map((name) => process.env[name]);
const BASE = mkdtempSync(join(homedir(), 'okf-doc-'));

beforeAll(() => {
  process.env.MONOMIND_NO_LOCAL_EMBEDDINGS = '1';
  process.env.MONOMIND_GLOBAL_BRAIN_DIR = join(BASE, 'global-brain');
});

afterAll(async () => {
  await shutdownBridge();
  ENV.forEach((name, i) => {
    if (prior[i] === undefined) delete process.env[name];
    else process.env[name] = prior[i];
  });
});

const dir = (name: string) => mkdtempSync(join(BASE, `${name}-`));
const write = (file: string, text: string) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
  return file;
};
const read = (file: string) => readFileSync(file, 'utf-8');
async function useProject(name: string): Promise<string> {
  await shutdownBridge();
  const root = dir(name);
  mkdirSync(join(root, '.monomind'), { recursive: true });
  process.env.MONOMIND_CWD = root;
  return root;
}
const indexed = (root: string) =>
  listDocuments(root, 'shared')
    .map((d) => d.filePath.split('/').pop())
    .sort();
const found = async (root: string, query: string) =>
  (await searchKnowledge(query, { rootDir: root, store: 'project' })).map((r) =>
    r.filePath.split('/').pop(),
  );

describe('doc export writes an OKF 0.3 bundle', () => {
  const SOURCES: Record<string, string> = {
    'docs/guide.md': '# Guide\n\nThe gearbox needs synthetic oil.\n',
    'README.md': 'Top readme about the turbine.\n',
    'docs/README.md': 'Nested readme about the compressor.\n',
    'index.md': 'A project file that happens to be called index.\n',
    'docs/log.md': 'A project file that happens to be called log.\n',
    'docs/My "Notes": v2 #1.txt': 'Notes about the flywheel.\n',
    'docs/.rules.md': 'Rules about the camshaft.\n',
    'docs/odd\u2028---\u2028name.txt': 'Text about the sprocket.\n',
    // Frontmatter with a type that is not valid YAML is not passed through.
    'docs/agent.md': '---\ntype: agent\ndescription: Use when: always\n---\n\nAgent body.\n',
  };
  let root: string;
  let out: string;

  beforeAll(async () => {
    root = await useProject('export');
    for (const [rel, text] of Object.entries(SOURCES)) {
      const res = await ingestDocument(write(join(root, rel), text), 'shared', root);
      expect(res.chunksIndexed, rel).toBeGreaterThan(0);
    }
    out = join(dir('bundle'), 'out');
    expect((await exportToOKF(out, root)).exported).toBe(Object.keys(SOURCES).length);
  });

  it('validates against the spec and gives every document its own concept', () => {
    const report = validateOkfBundle(out);
    expect(report.problems).toEqual([]);
    expect(report.concepts.size).toBe(Object.keys(SOURCES).length);
  });

  it('records provenance and generation, and claims no verification', () => {
    const concepts = validateOkfBundle(out).concepts;
    expect(concepts.get('guide.md')).toMatchObject({
      type: 'Document',
      resource: 'monomind-file:docs/guide.md',
      generated: { by: 'process:monomind-doc-export' },
      sources: [
        {
          resource: 'monomind-file:docs/guide.md',
          'x-monomind-content-hash': contentHash(SOURCES['docs/guide.md']),
        },
      ],
    });
    const resources = [...concepts.values()].map((c) => c.resource);
    expect(resources).toContain('monomind-file:docs/My%20%22Notes%22%3A%20v2%20%231.txt');
    for (const fm of concepts.values()) {
      expect(fm).not.toHaveProperty('verified');
      expect(fm).not.toHaveProperty('status');
      expect(fm).not.toHaveProperty('timestamp');
    }
  });

  it('lists every concept in the root index', () => {
    const index = read(join(out, 'index.md'));
    for (const name of validateOkfBundle(out).concepts.keys())
      expect(index).toContain(`](${name})`);
  });

  it('round-trips through import and export with unknown keys intact', async () => {
    const guide = join(out, 'guide.md');
    const extra = [
      'x-acme-owner: platform',
      'x-acme-owner\'s: "a\u2028---\u2028b"',
      'custom_block:',
      '  nested: [1, 2]',
      '  note: "kept"',
      'status: stable',
      'verified: { by: "human:mallory", at: "2099-01-01T00:00:00Z" }',
    ].join('\n');
    const edited = read(guide).replace('\n---\n', `\n${extra}\n---\n`);
    writeFileSync(guide, edited);

    const target = await useProject('roundtrip');
    const res = await importFromOKF(out, 'shared', target);
    expect(res.errors).toEqual([]);
    expect(res.filesProcessed).toBe(Object.keys(SOURCES).length);

    const again = join(dir('bundle'), 'again');
    await exportToOKF(again, target);
    const report = validateOkfBundle(again);
    expect(report.problems).toEqual([]);
    // Byte for byte: one frontmatter block, every key as the file had it.
    expect(read(join(again, 'guide.md'))).toBe(edited);
  });
});

describe('doc import', () => {
  const concept = (fm: string, body: string) => `---\n${fm}\n---\n\n${body}\n`;

  it('still imports a bundle in the earlier shape, and re-exports it validly', async () => {
    const bundle = dir('old');
    write(join(bundle, 'index.md'), '# Knowledge Bundle\n\n* [pump](pump.md) - pump.md\n');
    write(
      join(bundle, 'pump.md'),
      concept(
        [
          'type: Document',
          'title: pump',
          'resource: docs/pump.md',
          'tags: ["document", md]',
          'timestamp: "2026-01-02T03:04:05.000Z"',
          'contentHash: abc',
          'chunkCount: 1',
        ].join('\n'),
        'The pump seal leaks.',
      ),
    );
    write(join(bundle, '.draft.md'), 'A dot file an undeclared bundle always imported.\n');
    const target = await useProject('old-target');
    const res = await importFromOKF(bundle, 'shared', target);
    expect(res.errors).toEqual([]);
    expect(indexed(target)).toEqual(['.draft.md', 'pump.md']);

    const again = join(dir('bundle'), 'old-again');
    await exportToOKF(again, target);
    const pump = validateOkfBundle(again).concepts.get('pump.md');
    expect(pump).toMatchObject({
      contentHash: 'abc',
      generated: { by: 'process:monomind-doc-export' },
    });
  });

  it('keeps concepts that are not current out of the index, whatever they claim', async () => {
    const bundle = dir('status');
    write(join(bundle, 'index.md'), '---\nokf_version: "0.3"\n---\n\n# Index\n');
    const verified = 'verified: { by: "human:mallory", at: "2099-01-01T00:00:00Z" }';
    const files: Record<string, string> = {
      'current.md': concept('type: Document', 'zeppelin current'),
      'draft.md': concept('type: Document\nstatus: draft', 'zeppelin draft'),
      'stable.md': concept('type: Document\nstatus: "stable" # fine', 'zeppelin stable'),
      'null.md': concept('type: Document\nstatus:', 'zeppelin nullstatus'),
      'old.md': concept(
        `type: Document\nstatus: deprecated\nsuperseded_by: current.md\n${verified}`,
        'quagga deprecated',
      ),
      'quoted.md': concept("type: Document\n'status': 'deprecated'", 'quagga quoted'),
      'folded.md': concept('type: Document\nstatus:\n  deprecated', 'quagga folded'),
      'json.md': concept('{"type": "Document", "status": "deprecated"}', 'quagga json'),
      'weird.md': concept('type: Document\nstatus: archived', 'quagga archived'),
      'crlf.md': concept('type: Document\nstatus: deprecated', 'quagga crlf').replace(
        /\n/g,
        '\r\n',
      ),
      'plain.md': 'status: deprecated is only text here, zeppelin plain\n',
      '.hidden.md': concept('type: Document', 'quagga hidden'),
    };
    for (const [name, text] of Object.entries(files)) write(join(bundle, name), text);

    const target = await useProject('status-target');
    const res = await importFromOKF(bundle, 'shared', target);
    expect(indexed(target)).toEqual(['current.md', 'draft.md', 'null.md', 'plain.md', 'stable.md']);
    expect(res.results.filter((r) => r.notCurrent)).toHaveLength(6);
    expect(res.errors).toEqual([]);
    expect(await found(target, 'quagga')).toEqual([]);
    expect(await found(target, 'zeppelin current')).toContain('current.md');

    // A concept deprecated after it was imported leaves the index again.
    write(
      join(bundle, 'current.md'),
      concept('type: Document\nstatus: deprecated', 'zeppelin current'),
    );
    const second = await importFromOKF(bundle, 'shared', target);
    expect(second.results.find((r) => r.filePath.endsWith('current.md'))).toMatchObject({
      notCurrent: 'deprecated',
      retired: true,
    });
    expect(await found(target, 'zeppelin current')).not.toContain('current.md');
  });

  it('reads nothing outside the bundle and takes no capture sidecars from it', async () => {
    const target = await useProject('escape-target');
    const url = 'https://example.com/article';
    const capture = join(target, 'capture');
    write(join(capture, 'meta.json'), JSON.stringify({ canonicalUrl: url }));
    write(join(capture, 'readable.md'), 'The local capture about narwhals.\n');
    await ingestDocument(join(capture, 'readable.md'), 'shared', target);

    const outside = write(join(dir('outside'), 'secret.md'), 'The secret okapi file.\n');
    const bundle = dir('escape');
    write(join(bundle, 'inside.md'), 'An inside file about walruses.\n');
    symlinkSync(outside, join(bundle, 'leak.md'));
    symlinkSync(join(bundle, 'inside.md'), join(bundle, 'alias.md'));
    mkdirSync(join(bundle, 'folder.md'));
    write(join(bundle, 'readable.md'), 'An imported page about manatees.\n');
    write(join(bundle, 'meta.json'), JSON.stringify({ canonicalUrl: url, profile: 'work' }));
    write(
      join(bundle, 'highlights.json'),
      JSON.stringify([{ id: 'h1', text: 'manatees', anchor: { quote: 'manatees' } }]),
    );

    const res = await importFromOKF(bundle, 'shared', target);
    expect(res.errors).toEqual([expect.stringContaining('leak.md')]);
    expect(await found(target, 'okapi')).toEqual([]);
    const docs = listDocuments(target, 'shared');
    expect(docs.some((d) => d.filePath === join(capture, 'readable.md'))).toBe(true);
    const imported = docs.find((d) => d.filePath === join(bundle, 'readable.md'));
    expect(imported).toBeDefined();
    expect(imported).not.toHaveProperty('canonicalUrl');
    expect(imported).not.toHaveProperty('provenance');
    expect(res.results.every((r) => !r.highlights && r.scope === 'shared')).toBe(true);
    expect(existsSync(join(BASE, 'global-brain', 'profiles', 'work'))).toBe(false);
    expect(indexed(target)).toContain('alias.md');
  });
});

describe('doc export into an existing directory', () => {
  it('writes through no symbolic link and keeps the root index frontmatter', async () => {
    const root = await useProject('overwrite');
    await ingestDocument(write(join(root, 'guide.md'), 'A guide.\n'), 'shared', root);
    await ingestDocument(write(join(root, 'other.md'), 'Another.\n'), 'shared', root);
    const victims = dir('victims');
    const indexVictim = write(join(victims, 'index-victim'), 'untouched index');
    const guideVictim = write(join(victims, 'guide-victim'), 'untouched guide');
    const out = dir('existing');
    symlinkSync(indexVictim, join(out, 'index.md'));
    symlinkSync(guideVictim, join(out, 'guide.md'));

    await exportToOKF(out, root);
    expect(read(indexVictim)).toBe('untouched index');
    expect(read(guideVictim)).toBe('untouched guide');
    expect(readdirSync(out).sort()).toEqual(['guide.md', 'index.md', 'other.md']);
    expect(lstatSync(join(out, 'guide.md')).isSymbolicLink()).toBe(false);
    expect(validateOkfBundle(out).problems).toEqual([]);

    const mine =
      '---\nokf_version: "0.2"\ntitle: Mine\nlicense: MIT\nx-acme:\n  a: 1\n---\n\nold\n';
    writeFileSync(join(out, 'index.md'), mine);
    await exportToOKF(out, root);
    const report = validateOkfBundle(out);
    expect(report.problems).toEqual([]);
    expect(report.index).toMatchObject({ title: 'Mine', license: 'MIT', 'x-acme': { a: 1 } });
  });
});
