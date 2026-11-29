/**
 * The repository-wide measurement of #873: this repository at a pinned commit,
 * indexed from scratch in a temporary directory and scored against the type
 * checker and the gold questions. It reproduces the table of the issue.
 */

import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { getMonographImpact } from '../../src/mcp-tools/impact.js';
import { buildAsync } from '../../src/pipeline/orchestrator.js';
import { type EvalCase, type EvalMatch, evaluateRetrieval } from '../../src/search/eval.js';
import { searchGraphFused } from '../../src/search/fused-search.js';
import type { GateCase, Metrics, Verdict } from './gate.js';
import { callSlices, graphCalls, ratio, scoreCalls, scoreTestImports } from './score.js';
import { type CallKey, computeTruth, type TruthCall } from './truth.js';

/** The commit the audit of #869 measured. */
export const AUDIT_COMMIT = '98661f25f';

const PACKAGE = fileURLToPath(new URL('../..', import.meta.url));
const MONOGRAPH = '@monoes/monograph';
const CLI = '@monoes/monomindcli';

export interface RepoMeasurement {
  commit: string;
  metrics: Metrics;
  /** Milliseconds. */
  timings: { freshBuild: number; noChangeBuild: number; queryP50: number; queryP95: number };
  graph: { nodes: number; edges: number };
  verdicts: { c: GateCase<Database.Database>; verdict: Verdict }[];
}

const gold = (file: string): EvalCase[] =>
  JSON.parse(readFileSync(join(PACKAGE, 'eval', file), 'utf8')) as EvalCase[];

/** Production sources: the audit measured `src/` of each package, tests excluded. */
const inSources =
  (slice: (c: CallKey) => boolean) =>
  (c: CallKey): boolean =>
    slice(c) && c.from.includes('/src/') && c.to.includes('/src/');

function callMetrics(db: Database.Database, truth: ReturnType<typeof computeTruth>): Metrics {
  const graph = graphCalls(db);
  const slices = callSlices(truth);
  // A static call names its target directly; the rest go through a local
  // binding such as `const { f } = await import(..)` and are listed apart.
  const isStatic = (c: TruthCall) => c.via !== 'binding';
  const fixed = truth.calls.filter(isStatic);
  const metrics: Metrics = {};
  for (const [name, slice] of [
    ['monograph', slices.within(MONOGRAPH)],
    ['cli', slices.within(CLI)],
    ['cliCrossFile', slices.crossFile(CLI)],
    ['crossPackage', slices.crossPackage],
  ] as const) {
    const edges = inSources(slice);
    metrics[`calls.${name}.precision`] = scoreCalls(graph, truth.calls, edges).precision;
    metrics[`calls.${name}.recall`] = scoreCalls(graph, fixed, edges).recall;
    metrics[`calls.${name}.recallAllForms`] = scoreCalls(graph, truth.calls, edges).recall;
  }
  return metrics;
}

function testMetrics(db: Database.Database, truth: ReturnType<typeof computeTruth>): Metrics {
  // A dynamic import of a file the test also imports statically proves nothing
  // about dynamic imports, so only the others count.
  const key = (i: { test: string; target: string }) => `${i.test}\0${i.target}`;
  const statics = new Set(truth.testImports.filter((i) => !i.dynamic).map(key));
  const testImports = truth.testImports.filter((i) => !i.dynamic || !statics.has(key(i)));
  const score = scoreTestImports(db, { ...truth, testImports });
  return { 'testImports.static': score.static, 'testImports.dynamic': score.dynamic };
}

async function retrievalMetrics(db: Database.Database): Promise<Metrics> {
  const metrics: Metrics = {};
  const runs: [string, string, EvalMatch][] = [
    ['gold.substring', 'gold.json', 'substring'],
    ['gold', 'gold.json', 'exact'],
    ['goldCross', 'gold-cross.json', 'exact'],
  ];
  for (const [prefix, file, match] of runs) {
    const report = await evaluateRetrieval(db, gold(file), { k: 10, embedder: null, match });
    const add = (name: string, s: { cases: number; recallAtK: number; mrr: number }) => {
      const round = (x: number) => Math.round(x * 1000) / 1000;
      metrics[`${name}.recallAt10`] = ratio(Math.round(s.recallAtK * s.cases), s.cases);
      metrics[`${name}.mrr`] = ratio(round(s.mrr * s.cases), s.cases);
    };
    add(prefix, report);
    for (const [kind, summary] of Object.entries(report.byKind)) add(`${prefix}.${kind}`, summary);
  }
  return metrics;
}

async function latency(db: Database.Database): Promise<{ queryP50: number; queryP95: number }> {
  const times: number[] = [];
  for (let round = 0; round < 3; round++) {
    for (const c of gold('gold.json')) {
      const started = performance.now();
      await searchGraphFused(db, c.query, { limit: 10, scope: c.scope });
      times.push(performance.now() - started);
    }
  }
  times.sort((a, b) => a - b);
  const at = (p: number) => Math.round(times[Math.floor(times.length * p)]! * 10) / 10;
  return { queryP50: at(0.5), queryP95: at(0.95) };
}

/** The three impact answers #875 reports as missing a production caller. */
export const impactCases: GateCase<Database.Database>[] = [
  {
    name: 'extractSymbols',
    file: 'monograph/src/parsers/extractor.ts',
    caller: 'monograph/src/parsers/loader.ts',
  },
  {
    name: 'getMonographImpact',
    file: 'monograph/src/mcp-tools/impact.ts',
    caller: 'cli/src/mcp-tools/monograph/impact-tools-blast.ts',
  },
  {
    name: 'isBlockedModel',
    file: 'cli/src/shared/model-guard.ts',
    caller: 'cli/src/latest-models.ts',
  },
].map(({ name, file, caller }) => ({
  id: `repo/impact-${name}`,
  wants: `impact ${name} lists a caller in ${caller}`,
  knownFailure: 875 as const,
  check(db) {
    const result = getMonographImpact(db, { name, filePath: `packages/@monomind/${file}` });
    if (!result.node) return { holds: false, observed: `${name} is not in the graph` };
    const files = [
      ...result.directCallers,
      ...result.transitiveCallers.flatMap((group) => group.nodes),
    ].map((n) => n.filePath);
    return {
      holds: files.includes(`packages/@monomind/${caller}`),
      observed: `${result.riskLevel}, ${files.length} caller(s)`,
    };
  },
}));

export async function measureRepository(
  commit: string,
  log: (line: string) => void,
): Promise<RepoMeasurement> {
  const root = mkdtempSync(join(tmpdir(), 'mg-accuracy-repo-'));
  try {
    const top = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd: PACKAGE,
      encoding: 'utf8',
    }).trim();
    const archive = execFileSync('git', ['archive', commit], { cwd: top, maxBuffer: 1 << 30 });
    execFileSync('tar', ['-x', '-C', root], { input: archive });
    const build = async () => {
      const started = performance.now();
      const result = await buildAsync(root, { onProgress: () => {} });
      if (result.status !== 'built') throw new Error(`repository build: ${result.message}`);
      return { ms: Math.round(performance.now() - started), result };
    };
    log(`indexing ${commit} in ${root}`);
    const fresh = await build();
    log(`fresh build ${fresh.ms} ms; asking the type checker`);
    const truth = computeTruth(root);
    const db = new Database(join(root, '.monomind', 'monograph.db'), { readonly: true });
    // Everything is scored on the fresh build; the unchanged rebuild is only timed.
    const metrics: Metrics = {
      ...callMetrics(db, truth),
      ...testMetrics(db, truth),
      ...(await retrievalMetrics(db)),
    };
    const timings = { ...(await latency(db)), freshBuild: fresh.ms, noChangeBuild: 0 };
    const verdicts = await Promise.all(
      impactCases.map(async (c) => ({ c, verdict: await c.check(db) })),
    );
    db.close();
    log('scored; timing a rebuild with nothing changed (minutes at this size)');
    timings.noChangeBuild = (await build()).ms;
    return {
      commit,
      metrics,
      timings,
      graph: { nodes: fresh.result.nodes.after, edges: fresh.result.edges.after },
      verdicts,
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
