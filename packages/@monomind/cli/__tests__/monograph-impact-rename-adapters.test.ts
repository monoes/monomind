/**
 * Contract tests for the monograph_impact / monograph_rename MCP adapters.
 *
 * These drive the REGISTERED tool handlers (looked up out of the exported tool
 * arrays), not the underlying library functions — testing the library alone is
 * exactly what let the adapter field-name drift through:
 *
 *   - rename read `occurrences` / `references`; the library returns `changes`,
 *     so the tool printed "Occurrences: 0" no matter how many changes existed.
 *   - impact counted `affectedFiles` as "symbols" and recomputed risk labels
 *     with thresholds that disagreed with the library's own `riskLevel`.
 *
 * Every assertion below is written so that reintroducing either mismatch fails.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getMonographImpact: vi.fn(),
  getMonographContext: vi.fn(),
  getMonographRename: vi.fn(),
  openDb: vi.fn(() => ({ __mockDb: true })),
  closeDb: vi.fn(),
  // How a node is addressed and ordered (#882), without a database.
  symbolRefs: () => (n: { name: string; filePath: string; startLine?: number }) => ({
    id: `${n.filePath}:${n.name}`,
    lines: n.startLine ? `L${n.startLine}` : '',
    source: '',
  }),
  placeRank: () => 0,
  productionFirst: () => 0,
  testCommands: (_root: string, files: string[]) => ({
    commands: files.map((f) => `run ${f}`),
    unrunnable: [],
  }),
}));

vi.mock('@monoes/monograph', () => mocks);

// ── Helpers ─────────────────────────────────────────────────────────────────

function node(over: Record<string, unknown>) {
  return {
    id: 'n?',
    label: 'Function',
    name: 'anon',
    normLabel: 'function',
    isExported: true,
    ...over,
  };
}

async function callTool(name: string, input: Record<string, unknown>) {
  const { allMonographTools } = await import('../src/mcp-tools/monograph/index.js');
  const tool = allMonographTools.find((t) => t.name === name);
  if (!tool) throw new Error(`tool not registered: ${name}`);
  return (await tool.handler(input)) as {
    content: Array<{ type: string; text?: string }>;
    isError?: boolean;
  };
}

/** Readable prose block. */
const prose = (r: { content: Array<{ text?: string }> }) => r.content[0]?.text ?? '';
/** Machine-readable block emitted alongside the prose. */
const data = (r: { content: Array<{ text?: string }> }) => JSON.parse(r.content[1]?.text ?? 'null');

beforeEach(() => {
  vi.clearAllMocks();
  mocks.openDb.mockReturnValue({ __mockDb: true });
});

// ── Registration ────────────────────────────────────────────────────────────

describe('tool registration', () => {
  it('monograph_impact is in the default-exposed core tool set', async () => {
    const { monographTools } = await import('../src/mcp-tools/monograph/index.js');
    expect(monographTools.map((t) => t.name)).toContain('monograph_impact');
  });

  it('monograph_rename is registered (advanced set)', async () => {
    const { allMonographTools } = await import('../src/mcp-tools/monograph/index.js');
    expect(allMonographTools.map((t) => t.name)).toContain('monograph_rename');
  });
});

// ── monograph_impact ────────────────────────────────────────────────────────

describe('monograph_impact adapter renders the library result', () => {
  const impactResult = {
    node: node({ id: 'root', name: 'doWork', label: 'Function', filePath: 'src/a.ts', startLine: 10 }),
    directCallers: [
      node({ id: 'c1', name: 'callerOne', filePath: 'src/b.ts', startLine: 4 }),
      node({ id: 'c2', name: 'callerTwo', filePath: 'src/b.ts', startLine: 40 }),
    ],
    transitiveCallers: [
      { depth: 2, nodes: [node({ id: 'c3', name: 'callerThree', filePath: 'src/c.ts', startLine: 7 })] },
    ],
    affectedFiles: ['src/b.ts', 'src/c.ts'],
    affectedTests: ['src/__tests__/b.test.ts'],
    rankedTests: [{ filePath: 'src/__tests__/b.test.ts', tier: 'direct', score: 0.95, hops: 1 }],
    guessedCallers: [] as Record<string, unknown>[],
    riskScore: 0.3,
    riskLevel: 'MEDIUM',
  };

  it('lists guessed callers apart, capped, with their count (#874)', async () => {
    mocks.getMonographImpact.mockReturnValue({
      ...impactResult,
      guessedCallers: Array.from({ length: 7 }, (_, i) =>
        node({ id: `g${i}`, name: `guess${i}`, filePath: 'src/g.ts', startLine: i + 1 }),
      ),
    });
    const res = await callTool('monograph_impact', { name: 'doWork' });

    expect(prose(res)).toContain('Blast radius: 3 symbols across 2 files');
    expect(prose(res)).toContain(
      'Guessed callers (7, unverified: matched by name only, not counted above):\n  [Function] guess0  src/g.ts:1',
    );
    expect(prose(res)).toContain('… 2 more');
    expect(prose(res)).not.toContain('guess5');
  });

  it('lists callers through a base type apart, and says what the node overrides', async () => {
    mocks.getMonographImpact.mockReturnValue({
      ...impactResult,
      viaCallers: [node({ id: 'v1', name: 'save', filePath: 'src/d.ts', startLine: 3 })],
      via: { v1: 'Driver.transaction' },
      overrides: ['Driver.transaction'],
      possiblyIncomplete: true,
      untracedImporters: [],
    });
    const res = await callTool('monograph_impact', { name: 'doWork' });

    expect(prose(res)).toContain('Blast radius: 4 symbols across 2 files');
    expect(prose(res)).toContain('Risk: MEDIUM (0.30), possibly incomplete');
    expect(prose(res)).toContain(
      'Overrides Driver.transaction: a call of it may dispatch here, and not every such call is traced.',
    );
    expect(prose(res)).toContain('Callers (4: 1 via a base type or union, showing 4');
    expect(prose(res)).toContain('[Function] src/d.ts:save  L3 [via Driver.transaction]');
  });

  it('lists what passes the symbol on as a value apart from its callers', async () => {
    mocks.getMonographImpact.mockReturnValue({
      ...impactResult,
      valueReferences: [node({ id: 'v1', name: 'register', filePath: 'src/d.ts', startLine: 3 })],
    });
    const res = await callTool('monograph_impact', { name: 'doWork' });

    expect(prose(res)).toContain('Callers (4: 1 by value, showing 4');
    expect(prose(res)).toContain('[Function] src/d.ts:register  L3 [value reference]');
  });

  it('uses the library riskLevel instead of recomputing a label locally', async () => {
    // 0.30 is MEDIUM per the library's computeRiskLevel thresholds, but LOW
    // under the adapter's old local thresholds (>=0.8 HIGH / >=0.5 MEDIUM).
    mocks.getMonographImpact.mockReturnValue(impactResult);
    const res = await callTool('monograph_impact', { name: 'doWork' });

    expect(prose(res)).toContain('Risk: MEDIUM (0.30)');
    expect(prose(res)).not.toContain('LOW');
    expect(res.content).toHaveLength(1);
  });

  it('counts affectedFiles as files and callers as symbols', async () => {
    mocks.getMonographImpact.mockReturnValue(impactResult);
    const res = await callTool('monograph_impact', { name: 'doWork' });

    // Old bug: "Blast radius: 2 symbols affected" — that 2 was the file count.
    expect(prose(res)).toContain('Blast radius: 3 symbols across 2 files');
  });

  it('lists the tests to run', async () => {
    mocks.getMonographImpact.mockReturnValue(impactResult);
    const res = await callTool('monograph_impact', { name: 'doWork' });

    expect(prose(res)).toContain('Tests to run (1, closest first):');
    expect(prose(res)).toContain('src/__tests__/b.test.ts  [direct]');
    expect(prose(res)).toContain('Run those listed:\n  run src/__tests__/b.test.ts');
  });

  it('preserves per-caller source locations and the depth from the grouping', async () => {
    mocks.getMonographImpact.mockReturnValue(impactResult);
    const res = await callTool('monograph_impact', { name: 'doWork' });

    expect(prose(res)).toContain('[Function] src/b.ts:callerOne  L4 [depth 1]');
    expect(prose(res)).toContain('[Function] src/c.ts:callerThree  L7 [depth 2]');
  });

  it('reports truncation state when more callers exist than are listed', async () => {
    mocks.getMonographImpact.mockReturnValue({
      ...impactResult,
      directCallers: Array.from({ length: 35 }, (_, i) =>
        node({ id: `d${i}`, name: `caller${i}`, filePath: 'src/b.ts', startLine: i + 1 }),
      ),
      transitiveCallers: [],
    });
    const res = await callTool('monograph_impact', { name: 'doWork' });

    expect(prose(res)).toContain('Callers (35, showing 30, production first)');
    expect(prose(res)).toContain('… 5 more: category=callers offset=30');
  });

  it('reports "no symbol found" when the library returns a null node', async () => {
    mocks.getMonographImpact.mockReturnValue({
      node: null,
      directCallers: [],
      transitiveCallers: [],
      affectedFiles: [],
      affectedTests: [],
      guessedCallers: [],
      riskScore: 0,
      riskLevel: 'LOW',
    });
    const res = await callTool('monograph_impact', { name: 'nope' });
    expect(prose(res)).toContain('No symbol found: nope');
  });
});

// ── Ambiguous names (#405) ──────────────────────────────────────────────────

describe('impact/context list candidates when a name matches several definitions', () => {
  const candidates = [
    { id: 'real', name: 'bridgeStoreEntry', label: 'Function', filePath: 'src/memory/bridge.ts', startLine: 12 },
    { id: 'mock', name: 'bridgeStoreEntry', label: 'Function', filePath: 'src/__tests__/bridge.test.ts', startLine: 3 },
  ];
  const empty = { node: null, directCallers: [], transitiveCallers: [], affectedFiles: [], affectedTests: [] };

  it('monograph_impact returns the candidates, not a risk verdict', async () => {
    mocks.getMonographImpact.mockReturnValue({
      ...empty,
      riskScore: 0,
      riskLevel: 'LOW',
      ambiguous: true,
      candidates,
    });
    const res = await callTool('monograph_impact', { name: 'bridgeStoreEntry' });

    expect(prose(res)).toContain('"bridgeStoreEntry" matches 2 definitions');
    expect(prose(res)).toContain('nodeId=real  [Function] bridgeStoreEntry  src/memory/bridge.ts:12');
    expect(prose(res).indexOf('src/memory/bridge.ts')).toBeLessThan(
      prose(res).indexOf('bridge.test.ts'),
    );
    expect(prose(res)).not.toContain('Risk:');
    expect(res.content).toHaveLength(1);
  });

  it('monograph_impact forwards filePath and nodeId to the library', async () => {
    mocks.getMonographImpact.mockReturnValue({ ...empty, riskScore: 0, riskLevel: 'LOW' });
    await callTool('monograph_impact', { name: 'x', filePath: 'src/a.ts', nodeId: 'id1' });
    expect(mocks.getMonographImpact).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ name: 'x', filePath: 'src/a.ts', nodeId: 'id1' }),
    );
  });

  it('monograph_context lists callers through a base type with the member they call', async () => {
    mocks.getMonographContext.mockReturnValue({
      node: node({ id: 'root', name: 'find', filePath: 'src/a.ts', startLine: 2 }),
      callers: [],
      viaCallers: [node({ id: 'v1', name: 'search', filePath: 'src/b.ts', startLine: 9 })],
      via: { v1: 'Bank.find' },
      callees: [],
      imports: [],
      importedBy: [],
      community: null,
      inProcesses: [],
    });
    const res = await callTool('monograph_context', { name: 'find' });

    expect(prose(res)).toContain(
      'Callers via a base type or union (1):\n  [Function] src/b.ts:search  L9  via Bank.find',
    );
  });

  it('monograph_context lists what passes the symbol on as a value', async () => {
    mocks.getMonographContext.mockReturnValue({
      node: node({ id: 'root', name: 'run', filePath: 'src/a.ts', startLine: 2 }),
      callers: [],
      valueReferences: [node({ id: 'v1', name: 'register', filePath: 'src/b.ts', startLine: 9 })],
      callees: [],
      imports: [],
      importedBy: [],
      community: null,
      inProcesses: [],
    });
    const res = await callTool('monograph_context', { name: 'run' });

    expect(prose(res)).toContain(
      'Passed as a value by (not calls) (1):\n  [Function] src/b.ts:register  L9',
    );
  });

  it('monograph_context returns the candidates instead of one symbol', async () => {
    mocks.getMonographContext.mockReturnValue({
      node: null,
      callers: [],
      callees: [],
      imports: [],
      importedBy: [],
      community: null,
      inProcesses: [],
      ambiguous: true,
      candidates,
    });
    const res = await callTool('monograph_context', { name: 'bridgeStoreEntry' });

    expect(prose(res)).toContain('"bridgeStoreEntry" matches 2 definitions');
    expect(prose(res)).toContain('nodeId=mock  [Function] bridgeStoreEntry  src/__tests__/bridge.test.ts:3');
    expect(prose(res)).not.toContain('No symbol found');
  });

  it('monograph_context renders normally when the library resolved one node', async () => {
    mocks.getMonographContext.mockReturnValue({
      node: node({ id: 'real', name: 'bridgeStoreEntry', filePath: 'src/memory/bridge.ts', startLine: 12 }),
      callers: [node({ id: 'c1', name: 'storeA', filePath: 'src/a.ts', startLine: 1 })],
      callees: [],
      guessedCallers: [node({ id: 'g1', name: 'maybeStore', filePath: 'src/g.ts', startLine: 2 })],
      guessedCallees: [],
      guessedCounts: { callers: 1, callees: 0 },
      imports: [],
      importedBy: [],
      testedBy: [],
      fileTests: [],
      community: null,
      inProcesses: [],
      ambiguous: false,
      candidates: [],
    });
    const res = await callTool('monograph_context', {
      name: 'bridgeStoreEntry',
      filePath: 'src/memory/bridge.ts',
    });
    expect(prose(res)).toContain('Callers (1):');
    expect(prose(res)).toContain(
      'Guessed callers (1, unverified: matched by name only, not counted above):\n  [Function] maybeStore  src/g.ts:2',
    );
    expect(prose(res)).not.toContain('matches');
  });
});

// ── monograph_rename ────────────────────────────────────────────────────────

describe('monograph_rename adapter renders the library result', () => {
  const renameResult = {
    symbol: node({ id: 'sym', name: 'oldFn', label: 'Function', filePath: 'src/a.ts', startLine: 3 }),
    referencingFiles: ['src/b.ts', 'src/c.ts'],
    changes: [
      { file: 'src/b.ts', line: 10, before: 'const x = oldFn(1);', after: 'const x = newFn(1);' },
      { file: 'src/c.ts', line: 22, before: 'export { oldFn };', after: 'export { newFn };' },
    ],
  };

  it('reports the real change count from `changes` (not zero)', async () => {
    mocks.getMonographRename.mockReturnValue(renameResult);
    const res = await callTool('monograph_rename', { oldName: 'oldFn', newName: 'newFn' });

    // Old bug: read rn.occurrences ?? rn.references → always [] → "Occurrences: 0".
    expect(prose(res)).toContain('Changes: 2 across 2 files');
    expect(prose(res)).not.toMatch(/Occurrences:\s*0/);
    expect(data(res).changeCount).toBe(2);
  });

  it('renders before/after diffs with their source locations', async () => {
    mocks.getMonographRename.mockReturnValue(renameResult);
    const res = await callTool('monograph_rename', { oldName: 'oldFn', newName: 'newFn' });
    const text = prose(res);

    expect(text).toContain('Symbol: [Function] oldFn  src/a.ts:3');
    expect(text).toContain('src/b.ts:10');
    expect(text).toContain('- const x = oldFn(1);');
    expect(text).toContain('+ const x = newFn(1);');
    expect(text).toContain('src/c.ts:22');
    expect(data(res).changes).toEqual(renameResult.changes);
    expect(data(res).referencingFiles).toEqual(['src/b.ts', 'src/c.ts']);
  });

  it('ignores stray `occurrences`/`references` fields and trusts `changes`', async () => {
    // Guards the exact drift direction: if someone re-points the adapter at a
    // field name the library does not populate, this fails loudly.
    mocks.getMonographRename.mockReturnValue({
      symbol: renameResult.symbol,
      referencingFiles: [],
      changes: [],
      occurrences: [{ filePath: 'src/ghost.ts', line: 1 }],
      references: [{ filePath: 'src/ghost.ts', line: 2 }],
    });
    const res = await callTool('monograph_rename', { oldName: 'oldFn', newName: 'newFn' });

    expect(prose(res)).toContain('Changes: 0 across 0 files');
    expect(prose(res)).not.toContain('ghost.ts');
    expect(data(res).changeCount).toBe(0);
  });

  it('reports truncation state when more changes exist than are listed', async () => {
    mocks.getMonographRename.mockReturnValue({
      symbol: renameResult.symbol,
      referencingFiles: ['src/b.ts'],
      changes: Array.from({ length: 33 }, (_, i) => ({
        file: 'src/b.ts',
        line: i + 1,
        before: `oldFn(${i})`,
        after: `newFn(${i})`,
      })),
    });
    const res = await callTool('monograph_rename', { oldName: 'oldFn', newName: 'newFn' });

    expect(prose(res)).toContain('… 3 more');
    expect(data(res).truncated).toEqual({
      changesListedInText: 30,
      changesOmittedFromText: 3,
    });
    expect(data(res).changes).toHaveLength(33);
  });

  it('surfaces the library error field as an error result', async () => {
    mocks.getMonographRename.mockReturnValue({
      symbol: null,
      referencingFiles: [],
      changes: [],
      error: 'index is stale',
    });
    const res = await callTool('monograph_rename', { oldName: 'oldFn', newName: 'newFn' });

    expect(res.isError).toBe(true);
    expect(prose(res)).toContain('Rename failed: index is stale');
    expect(data(res).error).toBe('index is stale');
  });

  it('reports "symbol not found" when the library returns a null symbol', async () => {
    mocks.getMonographRename.mockReturnValue({
      symbol: null,
      referencingFiles: [],
      changes: [],
    });
    const res = await callTool('monograph_rename', { oldName: 'ghostFn', newName: 'newFn' });

    expect(res.isError).toBeUndefined();
    expect(prose(res)).toContain('Symbol not found: ghostFn');
  });
});
