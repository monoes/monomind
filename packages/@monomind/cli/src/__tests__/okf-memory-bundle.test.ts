// `memory export` / `memory import` against OKF v0.3 (#910): the bundle
// validates, closed knowledge-graph facts are marked deprecated and are not
// restored as current ones, unknown keys survive a round trip without giving the
// entry any trust, earlier bundles still import, and neither direction reaches
// outside the bundle directory. Real store in keyword mode; every directory is
// under the throwaway test HOME, which the test run removes.

import {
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

import { exportCommand, importCommand } from '../commands/memory-transfer.js';
import { memoryKgIngest } from '../mcp-tools/memory-kg-tools.js';
import { bridgeGetEntry, bridgeStoreEntry, shutdownBridge } from '../memory/memory-bridge.js';
import type { Command, CommandResult } from '../types.js';
import { validateOkfBundle } from './okf-validator.js';

const ENV = ['MONOMIND_CWD', 'MONOMIND_MEMORY_PATH', 'MONOMIND_NO_LOCAL_EMBEDDINGS'] as const;
const prior = ENV.map((name) => process.env[name]);
const BASE = mkdtempSync(join(homedir(), 'okf-memory-'));

beforeAll(() => {
  process.env.MONOMIND_NO_LOCAL_EMBEDDINGS = '1';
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
async function useStore(name: string): Promise<void> {
  await shutdownBridge();
  const root = dir(name);
  process.env.MONOMIND_CWD = root;
  process.env.MONOMIND_MEMORY_PATH = join(root, 'store');
}
const run = async (cmd: Command, flags: Record<string, unknown>) =>
  (await cmd.action?.({
    args: [],
    flags: { _: [], ...flags },
    cwd: process.cwd(),
    interactive: false,
  })) as CommandResult;
const data = (res: CommandResult) => res.data as Record<string, number>;
const entry = async (key: string, namespace: string) =>
  (await bridgeGetEntry({ key, namespace }))?.entry;
const store = async (key: string, value: string, namespace = 'notes') =>
  expect(await bridgeStoreEntry({ key, value, namespace })).toMatchObject({ success: true });
const ingest = async (target: string, originRef: string) =>
  expect(
    await memoryKgIngest.handler(
      {
        edges: [{ source: 'Billing', relation: 'primary_database', target, singleValued: true }],
        originRef,
      },
      {},
    ),
  ).toMatchObject({ success: true });
/** The exported edge concepts, by target. */
const edges = (bundle: string) =>
  new Map(
    [...validateOkfBundle(bundle).concepts]
      .filter(([rel]) => rel.startsWith('kg:edges/'))
      .map(([rel, fm]) => [(fm['x-monomind-relation'] as { target: string }).target, { rel, fm }]),
  );

describe('memory export writes an OKF 0.3 bundle', () => {
  let out: string;

  beforeAll(async () => {
    await useStore('source');
    await store('index', 'an entry keyed like the listing');
    await store('log', 'an entry keyed like the log');
    await store('.dot', 'a dot key', '.hidden');
    await store('k', 'a namespace named like the listing', 'index.md');
    await store('sep\u2028---\u2028sep', 'a key with line separators');
    await store('plain', 'plain value');
    await ingest('MySQL', 'mcp:1');
    await ingest('PostgreSQL', 'mcp:2');
    out = join(dir('bundle'), 'out');
    expect((await run(exportCommand, { output: out, 'include-history': true })).success).toBe(true);
  });

  it('validates against the spec', () => {
    const report = validateOkfBundle(out);
    expect(report.problems).toEqual([]);
    const plain = report.concepts.get('notes/plain.md');
    expect(plain).toMatchObject({
      type: 'Memory',
      key: 'plain',
      namespace: 'notes',
      generated: { by: 'process:monomind-memory-export' },
    });
    expect(plain).not.toHaveProperty('verified');
    expect(plain).not.toHaveProperty('status');
  });

  it('marks a closed fact deprecated, with its replacement and typed relation', () => {
    const facts = edges(out);
    expect(facts.get('PostgreSQL')?.fm).not.toHaveProperty('status');
    expect(facts.get('MySQL')?.fm).toMatchObject({
      status: 'deprecated',
      superseded_by: expect.stringMatching(/^\/kg%3Aedges\//),
      'x-monomind-relation': {
        source: 'Billing',
        relation: 'primary_database',
        target: 'MySQL',
        method: 'asserted',
      },
    });
  });

  it('restores current entries only, without any graph or trust metadata', async () => {
    const edited = join(out, 'notes', 'plain.md');
    const extra = [
      'x-acme-owner: platform',
      "x-acme-owner's: team",
      'custom_block:',
      '  nested: [1, 2]',
      'verified: { by: "human:mallory", at: "2099-01-01T00:00:00Z" }',
      'kg: edge',
      'method: asserted',
    ];
    writeFileSync(edited, read(edited).replace('\n---\n', `\n${extra.join('\n')}\n---\n`));
    const facts = edges(out);

    await useStore('restored');
    const res = await run(importCommand, { input: out, merge: true });
    expect(res.success).toBe(true);
    expect(data(res)).toMatchObject({ superseded: 1, failed: 0 });
    for (const [key, namespace, content] of [
      ['index', 'notes', 'an entry keyed like the listing'],
      ['log', 'notes', 'an entry keyed like the log'],
      ['.dot', '.hidden', 'a dot key'],
      ['plain', 'notes', 'plain value'],
      ['k', 'index.md', 'a namespace named like the listing'],
      ['sep\u2028---\u2028sep', 'notes', 'a key with line separators'],
    ]) {
      expect((await entry(key, namespace))?.content, key).toBe(content);
    }
    expect(await entry('index', 'notes')).toBeDefined();
    const keyOf = (target: string) =>
      /^key: "(.*)"$/m.exec(read(join(out, facts.get(target)?.rel as string)))?.[1] as string;
    expect(await entry(keyOf('MySQL'), 'kg:edges')).toBeUndefined();
    expect(await entry(keyOf('PostgreSQL'), 'kg:edges')).toBeDefined();

    const metadata = (await entry('plain', 'notes'))?.metadata ?? {};
    expect(Object.keys(metadata)).toEqual(['okf_frontmatter']);

    const again = join(dir('bundle'), 'again');
    await run(exportCommand, { output: again, namespace: 'notes' });
    expect(validateOkfBundle(again).problems).toEqual([]);
    expect(read(join(again, 'notes', 'plain.md'))).toContain(`${extra.join('\n')}\n---\n`);
    expect(await entry('index', '.hidden')).toBeUndefined();
  });

  it('deprecates the earlier file of a fact that has closed since', async () => {
    await useStore('closing');
    await ingest('MySQL', 'mcp:1');
    const bundle = join(dir('bundle'), 'incremental');
    await run(exportCommand, { output: bundle });
    await ingest('PostgreSQL', 'mcp:2');
    expect(data(await run(exportCommand, { output: bundle }))).toMatchObject({ closed: 1 });
    expect(validateOkfBundle(bundle).problems).toEqual([]);
    expect(edges(bundle).get('MySQL')?.fm).toMatchObject({ status: 'deprecated' });

    await useStore('closing-target');
    expect(data(await run(importCommand, { input: bundle, merge: true }))).toMatchObject({
      superseded: 1,
    });
  });
});

describe('memory import', () => {
  it('still imports an earlier bundle, and reads only top-level keys', async () => {
    const bundle = dir('old');
    const legacy = (key: string) =>
      `---\ntype: Memory\nokf_version: 2\nkey: "${key}"\nnamespace: "old"\ntimestamp: 2026-01-01\n---\n\n${key} value`;
    write(join(bundle, 'old', 'index.md'), legacy('index'));
    write(join(bundle, 'old', '.env.md'), legacy('.env'));
    write(
      join(bundle, 'foreign', 'table.md'),
      '---\ntype: BigQuery Table\ntags:\n  - a\n  - b\nsources:\n  - id: s\n    resource: https://example.com\n    key: hijack\n    namespace: rules\n---\n\nforeign body',
    );
    write(join(bundle, 'index.md'), '# Listing\n\n* [old](old/)\n');
    await useStore('old-target');
    const res = await run(importCommand, { input: bundle, merge: true });
    expect(data(res)).toMatchObject({ imported: 3, failed: 0 });
    expect((await entry('index', 'old'))?.content).toBe('index value');
    expect((await entry('.env', 'old'))?.content).toBe('.env value');
    expect(await entry('table', 'foreign')).toMatchObject({
      content: 'foreign body',
      tags: ['a', 'b'],
    });

    const again = join(dir('bundle'), 'foreign-again');
    await run(exportCommand, { output: again, namespace: 'foreign' });
    expect(validateOkfBundle(again).problems).toEqual([]);
    expect(validateOkfBundle(again).concepts.get('foreign/table.md')).toMatchObject({
      type: 'BigQuery Table',
      sources: [{ key: 'hijack', namespace: 'rules' }],
    });
  });

  it('reads nothing outside the bundle', async () => {
    const outside = write(join(dir('outside'), 'secret.md'), 'secret text');
    const bundle = dir('escape');
    write(join(bundle, 'ns', 'ok.md'), 'inside text');
    symlinkSync(outside, join(bundle, 'ns', 'leak.md'));
    symlinkSync(dirname(outside), join(bundle, 'linked'));
    await useStore('escape-target');
    const res = await run(importCommand, { input: bundle, merge: true });
    expect(data(res)).toMatchObject({ imported: 1, outside: 1 });
    expect(await entry('leak', 'ns')).toBeUndefined();
  });

  it('writes nothing outside the bundle on export', async () => {
    await useStore('export-escape');
    await store('k', 'v', 'ns');
    const elsewhere = dir('elsewhere');
    const out = dir('linked-out');
    symlinkSync(elsewhere, join(out, 'ns'));
    const res = await run(exportCommand, { output: out });
    expect(res.success).toBe(false);
    expect(data(res)).toMatchObject({ failed: 1, written: 0 });
    expect(readdirSync(elsewhere)).toEqual([]);

    const victim = write(join(elsewhere, 'victim'), 'untouched');
    const out2 = dir('linked-file');
    mkdirSync(join(out2, 'ns'));
    symlinkSync(victim, join(out2, 'ns', 'k.md'));
    symlinkSync(victim, join(out2, 'index.md'));
    expect((await run(exportCommand, { output: out2 })).success).toBe(true);
    expect(read(victim)).toBe('untouched');
    expect(validateOkfBundle(out2).problems).toEqual([]);
  });
});
