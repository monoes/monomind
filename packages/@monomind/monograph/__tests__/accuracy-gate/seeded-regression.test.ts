/**
 * Proof that the accuracy gate bites (#873): break call extraction (#874) or
 * import resolution (#875) inside the pipeline and the verdicts that pass in
 * accuracy.test.ts must fail, both cases and metrics.
 *
 * The two mocks are the seams the faults are seeded through. A change that
 * moves call extraction or import resolution elsewhere has to move them with it:
 * until then the faults do nothing and these tests fail.
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildCorpus } from './corpus.js';
import { cases, measure } from './evaluate.js';
import { type Baseline, judgeCase, judgeMetrics } from './gate.js';

type Fault = 'none' | 'no-calls' | 'no-method-calls' | 'no-imports' | 'no-package-imports';

const seeded = vi.hoisted(() => ({ fault: 'none' }));

vi.mock('../../src/pipeline/phases/call-site-extractors.js', async (importOriginal) => {
  const real =
    await importOriginal<typeof import('../../src/pipeline/phases/call-site-extractors.js')>();
  return {
    ...real,
    extractCallSites: (...args: Parameters<typeof real.extractCallSites>) => {
      if (seeded.fault === 'no-calls') return [];
      const sites = real.extractCallSites(...args);
      return seeded.fault === 'no-method-calls' ? sites.filter((s) => s.form !== 'method') : sites;
    },
  };
});

vi.mock('../../src/pipeline/phases/module-resolution.js', async (importOriginal) => {
  const real =
    await importOriginal<typeof import('../../src/pipeline/phases/module-resolution.js')>();
  return {
    ...real,
    buildAllImportMapsFromSource: (
      ...args: Parameters<typeof real.buildAllImportMapsFromSource>
    ) => {
      const maps = real.buildAllImportMapsFromSource(...args);
      if (seeded.fault === 'no-imports') return new Map<string, never>();
      if (seeded.fault === 'no-package-imports') {
        // Only specifiers that leave the importer's package are lost. Corpus
        // packages are two path segments deep (`packages/core`, `apps/web`).
        const packageDir = (path: string) => path.split('/').slice(0, 2).join('/');
        for (const [path, node] of args[1]) {
          const imports = maps.get(node.id);
          const leaves = (target?: string) =>
            target !== undefined && packageDir(target) !== packageDir(path);
          for (const target of imports?.modules.keys() ?? []) {
            if (leaves(target)) imports?.modules.delete(target);
          }
          for (const [name, bindings] of imports?.bindings ?? []) {
            if (bindings.some((b) => leaves(b.module))) imports?.bindings.delete(name);
          }
        }
      }
      return maps;
    },
  };
});

const baseline = JSON.parse(
  readFileSync(fileURLToPath(new URL('./baseline.json', import.meta.url)), 'utf8'),
) as Baseline;

/** Everything the gate would report for a build with this fault. */
async function problemsWith(fault: Fault): Promise<string[]> {
  seeded.fault = fault;
  const corpus = await buildCorpus();
  try {
    const problems = judgeMetrics(await measure(corpus), baseline);
    for (const c of cases) {
      // Never strict: the question is what a pull request would be failed for.
      const problem = judgeCase(c, await c.check(corpus), false);
      if (problem) problems.push(problem);
    }
    return problems;
  } finally {
    corpus.close();
  }
}

const failing = (problems: string[], ...ids: string[]): void => {
  for (const id of ids) {
    expect(
      problems.some((p) => p.startsWith(`${id} `) || p.startsWith(`${id}:`)),
      `the gate should fail on ${id}; it reported:\n${problems.join('\n')}`,
    ).toBe(true);
  }
};

describe('accuracy gate against seeded regressions', () => {
  afterEach(() => {
    seeded.fault = 'none';
  });

  it('passes the unmodified pipeline', async () => {
    expect(await problemsWith('none')).toEqual([]);
  }, 120_000);

  it('fails when call extraction finds nothing (#874)', async () => {
    failing(
      await problemsWith('no-calls'),
      'calls.recall',
      'calls.crossPackage.recall',
      'calls/imported-function',
      'calls/same-file',
      'impact/direct-and-transitive',
    );
  }, 120_000);

  it('fails when call extraction loses method calls only (#874)', async () => {
    failing(
      await problemsWith('no-method-calls'),
      'calls.recall',
      'calls/this-receiver',
      'calls/typed-receiver',
      'calls/namespace-import',
    );
  }, 120_000);

  it('fails when imports stop resolving (#875)', async () => {
    failing(
      await problemsWith('no-imports'),
      'calls.recall',
      'calls.crossPackage.recall',
      'testImports.static',
      'calls/imported-function',
      'calls/workspace-package-entry',
      'tests/static-edge',
    );
  }, 120_000);

  it('fails when only cross-package imports stop resolving (#875)', async () => {
    failing(
      await problemsWith('no-package-imports'),
      'calls.crossPackage.recall',
      'calls/workspace-package-entry',
      'impact/cross-package-entry',
    );
  }, 120_000);
});
