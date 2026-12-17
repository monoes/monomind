// OKF 0.3 against the spec authors' own bundle (#910). `okf-validator.ts` is this
// repository's reading of the spec, so a bundle written by someone else is the
// check that reading is not just agreeing with the exporter. The Acme Retail
// bundle is vendored from open-knowledge-format/open-knowledge-format (Apache-2.0,
// commit dfef2d1572aba0f9a1b7d305f6cf02836b62cce1, bundles/acme_retail), with its
// LICENSE beside it in fixtures/okf-spec.

import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { exportToOKF, importFromOKF, listDocuments } from '../knowledge/document-pipeline.js';
import { shutdownBridge } from '../memory/memory-bridge.js';
import { validateOkfBundle } from './okf-validator.js';

const ACME = fileURLToPath(new URL('./fixtures/okf-spec/acme_retail', import.meta.url));
const ENV = ['MONOMIND_CWD', 'MONOMIND_GLOBAL_BRAIN_DIR', 'MONOMIND_NO_LOCAL_EMBEDDINGS'] as const;
const prior = ENV.map((name) => process.env[name]);
const BASE = mkdtempSync(join(homedir(), 'okf-spec-'));
const CONCEPTS = 9;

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
  rmSync(BASE, { recursive: true, force: true });
});

describe("the spec authors' Acme Retail bundle", () => {
  it('passes the validator, so the validator accepts what the spec calls valid', () => {
    const report = validateOkfBundle(ACME);
    expect(report.problems).toEqual([]);
    expect(report.concepts.size).toBe(CONCEPTS);
    expect(report.index?.okf_version).toBe('0.3');
  });

  it('is still rejected when the bundle is made invalid', () => {
    const broken = join(BASE, 'broken');
    cpSync(ACME, broken, { recursive: true });
    const file = join(broken, 'metrics', 'revenue.md');
    writeFileSync(file, readFileSync(file, 'utf-8').replace(/^status: .*\n/m, 'status: [open\n'));
    expect(validateOkfBundle(broken).problems.length).toBeGreaterThan(0);
  });

  it('imports, and what monomind exports from it validates and keeps its keys', async () => {
    await shutdownBridge();
    const root = mkdtempSync(join(BASE, 'project-'));
    mkdirSync(join(root, '.monomind'), { recursive: true });
    process.env.MONOMIND_CWD = root;

    // The importer reads one directory level (it exports a flat bundle), and the
    // spec's bundle is a tree: flatten its concepts, which is all it can take.
    const flat = join(BASE, 'flat');
    mkdirSync(flat);
    cpSync(join(ACME, 'index.md'), join(flat, 'index.md'));
    for (const dir of ['metrics', 'tables', 'policies', 'computations', 'skills'])
      for (const name of readdirSync(join(ACME, dir)).filter((n) => n !== 'index.md'))
        cpSync(join(ACME, dir, name), join(flat, name));

    const res = await importFromOKF(flat, 'shared', root);
    expect(res.errors).toEqual([]);
    // `status: deprecated` (gross-margin-legacy) stays out of the index.
    expect(res.filesSkipped).toBe(1);
    expect(listDocuments(root, 'shared')).toHaveLength(CONCEPTS - 1);

    const out = join(BASE, 'out');
    await exportToOKF(out, root);
    const report = validateOkfBundle(out);
    expect(report.problems).toEqual([]);

    const margin = report.concepts.get('gross-margin.md');
    expect(margin).toMatchObject({ type: 'Metric', 'x-acme-not': expect.any(Array) });
    // Another producer's `verified` is text; this export does not add its own.
    expect(readFileSync(join(out, 'gross-margin.md'), 'utf-8')).toContain('human:jsmith@acme');
  });
});
