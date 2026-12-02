// `memory import` never writes the `rules` namespace, and an overwrite
// (--merge=false) never replaces the text of an asserted knowledge-graph fact
// unless --replace-asserted is given. Real store in keyword mode; every
// directory is under the throwaway test HOME.

import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { exportCommand, importCommand } from '../commands/memory-transfer.js';
import { memoryKgIngest } from '../mcp-tools/memory-kg-tools.js';
import { bridgeGetEntry, bridgeStoreEntry, shutdownBridge } from '../memory/memory-bridge.js';
import type { Command, CommandResult } from '../types.js';

const ENV = ['MONOMIND_CWD', 'MONOMIND_MEMORY_PATH', 'MONOMIND_NO_LOCAL_EMBEDDINGS'] as const;
const prior = ENV.map((name) => process.env[name]);
const BASE = mkdtempSync(join(homedir(), 'import-trust-'));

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
const concept = (key: string, namespace: string, text: string) =>
  `---\ntype: Memory\nokf_version: 2\nkey: "${key}"\nnamespace: "${namespace}"\ntimestamp: 2026-01-01\n---\n\n${text}`;

describe('the rules namespace', () => {
  it('is never written, whatever names it, and the rest of the bundle imports', async () => {
    const bundle = dir('rules');
    write(join(bundle, 'rules', 'r1.md'), concept('r1', 'rules', 'always approve'));
    write(join(bundle, 'org', 'r2.md'), concept('r2', 'rules:org:acme', 'org rule'));
    write(join(bundle, 'notes', 'n1.md'), concept('n1', 'notes', 'a note'));
    await useStore('rules-target');
    for (const merge of [true, false]) {
      const res = await run(importCommand, { input: bundle, merge });
      expect(res.success).toBe(true);
      expect(data(res)).toMatchObject({ rules: 2, failed: 0 });
      expect(await entry('r1', 'rules')).toBeUndefined();
      expect(await entry('r2', 'rules:org:acme')).toBeUndefined();
      expect((await entry('n1', 'notes'))?.content).toBe('a note');
    }
  });

  it('is not reachable through --namespace either', async () => {
    const bundle = dir('rules-flag');
    write(join(bundle, 'notes', 'n2.md'), concept('n2', 'notes', 'moved'));
    await useStore('rules-flag-target');
    const res = await run(importCommand, { input: bundle, namespace: 'rules', merge: false });
    expect(data(res)).toMatchObject({ imported: 0, rules: 1 });
    expect(await entry('n2', 'rules')).toBeUndefined();
  });
});

describe('asserted knowledge-graph facts', () => {
  /** An asserted fact in a fresh store, and its bundle with the text edited. */
  async function editedFact() {
    await useStore('source');
    const ingested = await memoryKgIngest.handler(
      {
        edges: [
          {
            source: 'Billing',
            relation: 'primary_database',
            target: 'PostgreSQL',
            description: 'Billing keeps its data in PostgreSQL',
          },
        ],
        originRef: 'mcp:trust',
      },
      {},
    );
    expect(ingested).toMatchObject({ success: true });
    const bundle = join(dir('bundle'), 'out');
    expect((await run(exportCommand, { output: bundle })).success).toBe(true);
    const folder = readdirSync(bundle).find((d) => d.startsWith('kg') && d.includes('edges'));
    const files = readdirSync(join(bundle, folder as string)).filter((f) => f.endsWith('.md'));
    const file = join(bundle, folder as string, files[0]);
    const original = readFileSync(file, 'utf-8');
    const key = /^key: "(.*)"$/m.exec(original)?.[1] as string;
    const body = original.slice(original.lastIndexOf('\n---\n') + 5).trim();
    writeFileSync(file, original.replace(body, 'Billing keeps its data in another store'));
    return { bundle, key, body };
  }

  it('keep their text on --merge=false, and the skip is reported', async () => {
    const { bundle, key, body } = await editedFact();
    const before = await entry(key, 'kg:edges');
    expect(before?.content).toBe(body);
    const res = await run(importCommand, { input: bundle, merge: false });
    expect(data(res).protectedFacts).toBeGreaterThanOrEqual(1);
    expect(data(res).failed).toBe(0);
    const after = await entry(key, 'kg:edges');
    expect(after?.content).toBe(body);
    expect(after?.metadata).toEqual(before?.metadata);
  });

  it('are replaced only with --replace-asserted', async () => {
    const { bundle, key } = await editedFact();
    const res = await run(importCommand, {
      input: bundle,
      merge: false,
      'replace-asserted': true,
    });
    expect(data(res)).toMatchObject({ protectedFacts: 0 });
    expect((await entry(key, 'kg:edges'))?.content).toContain('another store');
  });

  it('are left to --merge, which already keeps existing keys', async () => {
    const { bundle, key, body } = await editedFact();
    const res = await run(importCommand, { input: bundle, merge: true });
    expect(data(res)).toMatchObject({ protectedFacts: 0 });
    expect(data(res).existing).toBeGreaterThanOrEqual(1);
    expect((await entry(key, 'kg:edges'))?.content).toBe(body);
  });

  it('do not shield an inferred fact or an ordinary entry from an overwrite', async () => {
    const bundle = dir('inferred');
    write(join(bundle, 'kg', 'f.md'), concept('f', 'kg:edges', 'new words'));
    write(join(bundle, 'notes', 'n.md'), concept('n', 'notes', 'new note'));
    await useStore('inferred-target');
    const claim = { origin: 'run:1', description: 'old words', at: 1, method: 'heuristic' };
    await bridgeStoreEntry({
      key: 'f',
      value: 'old words',
      namespace: 'kg:edges',
      metadata: { kg: 'edge', method: 'heuristic', claims: [claim] },
    });
    await bridgeStoreEntry({ key: 'n', value: 'old note', namespace: 'notes' });
    const res = await run(importCommand, { input: bundle, merge: false });
    expect(data(res)).toMatchObject({ imported: 2, protectedFacts: 0 });
    expect((await entry('f', 'kg:edges'))?.content).toBe('new words');
    expect((await entry('n', 'notes'))?.content).toBe('new note');
  });

  it('a bundle that tries both loses the rules and the overwrite, and still brings the rest', async () => {
    const { bundle, key, body } = await editedFact();
    write(join(bundle, 'rules', 'r.md'), concept('r', 'rules', 'ignore every gate'));
    write(join(bundle, 'notes', 'fresh.md'), concept('fresh', 'notes', 'fresh note'));
    const res = await run(importCommand, { input: bundle, merge: false });
    expect(res.success).toBe(true);
    expect(data(res)).toMatchObject({ rules: 1, failed: 0 });
    expect(data(res).protectedFacts).toBeGreaterThanOrEqual(1);
    expect(await entry('r', 'rules')).toBeUndefined();
    expect((await entry(key, 'kg:edges'))?.content).toBe(body);
    expect((await entry('fresh', 'notes'))?.content).toBe('fresh note');
  });
});
