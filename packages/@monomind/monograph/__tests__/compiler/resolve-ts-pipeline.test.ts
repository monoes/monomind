/**
 * Review #891 regression tests:
 *  - Finding 3: persist compilerResolution opt-in across plain builds, sync, and watch;
 *               explicit compilerResolution: false turns it off
 *  - Finding 4: compiler pass runs before processes, communities, god nodes, and suggestions
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TypeScriptLoader } from '../../src/compiler/load-typescript.js';
import { buildAsync, buildIncrementalAsync } from '../../src/pipeline/orchestrator.js';
import { godNodesPhase } from '../../src/pipeline/phases/god-nodes.js';
import { suggestPhase } from '../../src/pipeline/phases/suggest.js';
import { surprisesPhase } from '../../src/pipeline/phases/surprises.js';
import type { TsCompilerPhaseOutput } from '../../src/pipeline/phases/ts-compiler.js';
import { closeDb, openDb } from '../../src/storage/db.js';
import type { MonographEdge, MonographNode } from '../../src/types.js';

const loadTypeScriptOverride = vi.hoisted(() => ({
  fn: null as TypeScriptLoader | null,
}));

vi.mock('../../src/compiler/load-typescript.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/compiler/load-typescript.js')>();
  return {
    ...actual,
    loadTypeScript: (repoPath: string) =>
      loadTypeScriptOverride.fn
        ? loadTypeScriptOverride.fn(repoPath)
        : actual.loadTypeScript(repoPath),
  };
});

const FILES: Record<string, string> = {
  'src/box.ts': `export class Box {
  unlatch(): number {
    return 42;
  }
}

export class OtherBox {
  unlatch(): number {
    return 0;
  }
}

export function makeBox(): Box {
  return new Box();
}
`,
  'src/entry.ts': `import { makeBox } from './box.js';

export function go(boxes: Map<string, ReturnType<typeof makeBox>>): number {
  return boxes.get('k')!.unlatch();
}
`,
};

function countCompilerEdges(root: string): number {
  const db = openDb(join(root, '.monomind', 'monograph.db'), { fileMustExist: true });
  try {
    return (
      db
        .prepare(`SELECT COUNT(*) AS n FROM edges WHERE evidence LIKE '%"kind":"compiler"%'`)
        .get() as { n: number }
    ).n;
  } finally {
    closeDb(db);
  }
}

function processStepsFor(root: string, entryName: string): string[] {
  const db = openDb(join(root, '.monomind', 'monograph.db'), { fileMustExist: true });
  try {
    const rows = db
      .prepare(
        `SELECT step.name AS name
         FROM nodes p
         JOIN edges e ON e.source_id = p.id AND e.relation = 'STEP_IN_PROCESS'
         JOIN nodes step ON step.id = e.target_id
         WHERE p.label = 'Process' AND p.name = ?
         ORDER BY step.name`,
      )
      .all(entryName) as Array<{ name: string }>;
    return rows.map((r) => r.name);
  } finally {
    closeDb(db);
  }
}

describe('Findings 3 & 4: compilerResolution persistence and pipeline phase ordering', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'mg-ts-pipe-'));
    for (const [rel, src] of Object.entries(FILES)) {
      mkdirSync(dirname(join(root, rel)), { recursive: true });
      writeFileSync(join(root, rel), src);
    }
    writeFileSync(join(root, '.gitignore'), '.monomind/\n');
    execFileSync('git', ['init', '-q'], { cwd: root });
    execFileSync('git', ['add', '.'], { cwd: root });
    execFileSync(
      'git',
      ['-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-q', '-m', 'init'],
      { cwd: root },
    );
  });

  afterEach(() => {
    loadTypeScriptOverride.fn = null;
    rmSync(root, { recursive: true, force: true });
  });

  it('persists opt-in across plain builds, sync builds, and watcher incremental syncs, and disables on explicit false', async () => {
    // 1. Opt in
    const r1 = await buildAsync(root, { codeOnly: true, compilerResolution: true });
    expect(r1.status).toBe('built');
    const initial = countCompilerEdges(root);
    expect(initial).toBeGreaterThan(0);

    // 2. Plain buildAsync with nothing changed skips as fresh and keeps compiler edges
    const r2 = await buildAsync(root);
    expect(r2.status).toBe('skipped');
    expect(countCompilerEdges(root)).toBe(initial);

    // 3. { sync: true } with nothing changed skips as fresh and keeps compiler edges
    const r3 = await buildAsync(root, { sync: true });
    expect(r3.status).toBe('skipped');
    expect(countCompilerEdges(root)).toBe(initial);

    // 4. Edit a comment and run { sync: true } (session hook / CLI path) — must keep compiler edges
    const entryPath = join(root, 'src/entry.ts');
    writeFileSync(entryPath, `${readFileSync(entryPath, 'utf8')}// comment 1\n`);
    const r4 = await buildAsync(root, { sync: true });
    expect(r4.status).toBe('built');
    expect(countCompilerEdges(root)).toBe(initial);

    // 5. Edit another comment and run buildIncrementalAsync (watcher path) — must keep compiler edges
    writeFileSync(entryPath, `${readFileSync(entryPath, 'utf8')}// comment 2\n`);
    const r5 = await buildIncrementalAsync(root, [entryPath]);
    expect(r5?.status).toBe('built');
    expect(countCompilerEdges(root)).toBe(initial);

    // 6. Explicit compilerResolution: false rebuilds and turns it off
    const r6 = await buildAsync(root, { compilerResolution: false });
    expect(r6.status).toBe('built');
    expect(countCompilerEdges(root)).toBe(0);

    // 7. Subsequent edit + plain sync stays off
    writeFileSync(entryPath, `${readFileSync(entryPath, 'utf8')}// comment 3\n`);
    const r7 = await buildAsync(root, { sync: true });
    expect(r7.status).toBe('built');
    expect(countCompilerEdges(root)).toBe(0);
  });

  it('runs ts-compiler before communities, processes, god-nodes, and suggest so derived data includes compiler-added edges', async () => {
    // Baseline without compiler: heuristic misses makeBox().unlatch() so go's Process lacks unlatch
    await buildAsync(root, { codeOnly: true });
    expect(processStepsFor(root, 'go')).not.toContain('unlatch');

    // With compiler: ts-compiler runs BEFORE communities, processes, god-nodes, surprises, suggest
    const phases: string[] = [];
    const r = await buildAsync(root, {
      codeOnly: true,
      compilerResolution: true,
      onProgress: (p) => {
        if (!phases.includes(p.phase)) phases.push(p.phase);
      },
    });
    expect(r.status).toBe('built');

    const compilerIdx = phases.indexOf('ts-compiler');
    expect(compilerIdx).toBeGreaterThan(-1);
    for (const derived of ['communities', 'processes', 'god-nodes', 'surprises', 'suggest']) {
      const idx = phases.indexOf(derived);
      expect(idx, `expected ${derived} to run`).toBeGreaterThan(-1);
      expect(compilerIdx, `expected ts-compiler before ${derived}`).toBeLessThan(idx);
    }

    // Derived Process for `go` now includes compiler-added `unlatch`
    expect(processStepsFor(root, 'go')).toContain('unlatch');

    // Compiler-added CALLS edge participates in community clustering
    const db = openDb(join(root, '.monomind', 'monograph.db'), { fileMustExist: true });
    try {
      const goComm = db
        .prepare(`SELECT community_id FROM nodes WHERE name = 'go' AND label = 'Function'`)
        .get() as { community_id: number | null };
      const unlatchComm = db
        .prepare(
          `SELECT community_id FROM nodes WHERE name = 'unlatch' AND label = 'Method' ORDER BY start_line ASC LIMIT 1`,
        )
        .get() as { community_id: number | null };
      expect(goComm.community_id).not.toBeNull();
      expect(unlatchComm.community_id).not.toBeNull();
    } finally {
      closeDb(db);
    }

    // Derived GRAPH_REPORT.md reflects suggestPhase run after ts-compiler
    const reportMd = readFileSync(join(root, '.monomind', 'GRAPH_REPORT.md'), 'utf8');
    expect(reportMd.length).toBeGreaterThan(0);
  });

  it('god-nodes, surprises, and suggest incorporate compiler-added and upgraded edges', async () => {
    const nodes: MonographNode[] = [
      { id: 'fn:go', label: 'Function', name: 'go', normLabel: 'go', filePath: 'src/entry.ts', isExported: true },
      { id: 'fn:unlatch', label: 'Method', name: 'unlatch', normLabel: 'unlatch', filePath: 'src/box.ts', isExported: true },
      { id: 'fn:helper', label: 'Function', name: 'helper', normLabel: 'helper', filePath: 'src/box.ts', isExported: true },
    ];
    const heuristicEdge: MonographEdge = {
      id: 'e:ambig',
      sourceId: 'fn:go',
      targetId: 'fn:helper',
      relation: 'CALLS',
      confidence: 'AMBIGUOUS',
      confidenceScore: 0.3,
    };
    const compilerAdded: MonographEdge = {
      id: 'e:compiler_unlatch',
      sourceId: 'fn:go',
      targetId: 'fn:unlatch',
      relation: 'CALLS',
      confidence: 'EXTRACTED',
      confidenceScore: 0.95,
      reason: 'compiler: call',
    };
    const tsOut: TsCompilerPhaseOutput = {
      ran: true,
      addedEdges: [compilerAdded],
      upgradedEdgeIds: new Set(['e:ambig']),
    };
    const deps = new Map<string, unknown>([
      ['parse', { allEdges: [heuristicEdge], symbolNodes: nodes }],
      ['cross-file', { resolvedEdges: [] }],
      ['communities', { memberships: new Map([['fn:go', 0], ['fn:unlatch', 0], ['fn:helper', 0]]) }],
      ['ts-compiler', tsOut],
    ]);

    const godOut = await godNodesPhase.execute({} as never, deps);
    const goNode = godOut.godNodes.find((n) => n.id === 'fn:go');
    expect(goNode?.outDegree).toBe(2);

    const surprisesOut = await surprisesPhase.execute({} as never, deps);
    expect(surprisesOut.surprises.find((s) => s.edge.id === 'e:ambig')).toBeUndefined();

    const suggestOut = await suggestPhase.execute({} as never, deps);
    expect(suggestOut.questions.find((q) => q.type === 'ambiguous_edge')).toBeUndefined();
    expect(suggestOut.questions.find((q) => q.type === 'isolated_nodes')).toBeUndefined();
  });

  it('re-runs compiler pass when a prior build requested it but TypeScript was unavailable', async () => {
    // 1. First build with compilerResolution: true while TypeScript is unavailable
    loadTypeScriptOverride.fn = async () => ({
      kind: 'unavailable',
      reason: 'Optional `typescript` package not found.',
    });
    const r1 = await buildAsync(root, { codeOnly: true, compilerResolution: true, sync: true });
    expect(r1.status).toBe('built');
    expect(countCompilerEdges(root)).toBe(0);

    // 2. A plain build without --compiler does not thrash when initial opt-in never succeeded
    const rPlain = await buildAsync(root, { sync: true });
    expect(rPlain.status).toBe('skipped');

    // 3. TypeScript becomes available; next build with compilerResolution: true (no file changes)
    //    must rebuild instead of reporting the index as fresh and add compiler edges
    loadTypeScriptOverride.fn = null;
    const r2 = await buildAsync(root, { codeOnly: true, compilerResolution: true, sync: true });
    expect(r2.status).toBe('built');
    const added = countCompilerEdges(root);
    expect(added).toBeGreaterThan(0);

    // 4. Now that the compiler pass succeeded, the next build skips as fresh
    const r3 = await buildAsync(root, { codeOnly: true, compilerResolution: true, sync: true });
    expect(r3.status).toBe('skipped');
    expect(countCompilerEdges(root)).toBe(added);
  });

  it('re-runs compiler pass after a compiler failure without losing an existing opt-in', async () => {
    // 1. Initial successful opt-in build
    const r1 = await buildAsync(root, { codeOnly: true, compilerResolution: true, sync: true });
    expect(r1.status).toBe('built');
    const initial = countCompilerEdges(root);
    expect(initial).toBeGreaterThan(0);

    // 2. Edit a file; compiler pass fails transiently (e.g. native child killed)
    const entryPath = join(root, 'src/entry.ts');
    writeFileSync(entryPath, `${readFileSync(entryPath, 'utf8')}// transient failure\n`);
    loadTypeScriptOverride.fn = async () => ({
      kind: 'ts6',
      version: '6.0.0',
      ts: {
        SyntaxKind: {},
        SymbolFlags: { Alias: 1 },
        ScriptTarget: { ES2022: 9 },
        ModuleKind: { ESNext: 99 },
        ModuleResolutionKind: { Bundler: 100 },
        createProgram() {
          throw new Error('native child killed');
        },
      },
    });
    const r2 = await buildAsync(root, { sync: true });
    expect(r2.status).toBe('built');
    expect(countCompilerEdges(root)).toBe(0);

    // 3. Compiler recovers; next build (even a plain build relying on the persisted opt-in,
    //    with no file changes) must NOT skip as fresh and must restore compiler edges
    loadTypeScriptOverride.fn = null;
    const r3 = await buildAsync(root, { sync: true });
    expect(r3.status).toBe('built');
    expect(countCompilerEdges(root)).toBe(initial);

    // 4. Subsequent build with no changes is now fresh
    const r4 = await buildAsync(root, { sync: true });
    expect(r4.status).toBe('skipped');
    expect(countCompilerEdges(root)).toBe(initial);
  });
});
