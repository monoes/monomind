import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import { fuseSurfaces, routeQuery, surfacesFor } from '../memory/query-router.js';
import { handleOrgKnowledgeRoutes } from '../ui/routes-org-knowledge.mjs';

interface MockRow {
  id: string;
  key: string;
  content: string;
  score: number;
  method?: string;
  coverage?: number;
  tags?: string[];
}

function makeBridge(data: Record<string, MockRow[]>, calls: Array<Record<string, unknown>>) {
  return {
    bridgeSearchEntries: async (options: Record<string, unknown>) => {
      calls.push(options);
      const ns = String(options.namespace ?? '');
      const rows = (data[ns] ?? []).slice(0, Number(options.limit ?? 10));
      return {
        success: true,
        searchMethod: 'keyword',
        results: rows.map((r) => ({
          method: 'keyword',
          coverage: 1,
          ...r,
        })),
      };
    },
  };
}

async function postSearch(
  payload: Record<string, unknown>,
  bridge: ReturnType<typeof makeBridge>,
): Promise<{ results: Array<{ id: string; key: string; memory?: boolean; rule?: boolean }> }> {
  const req = Object.assign(new EventEmitter(), { method: 'POST' });
  let done!: (body: string) => void;
  const body = new Promise<string>((resolve) => {
    done = resolve;
  });
  const res = { writeHead: () => {}, end: (text: string) => done(text) };
  await handleOrgKnowledgeRoutes(req, res, '/api/knowledge/search', null, {
    _getKnowledgeBridge: async () => bridge,
  });
  req.emit('data', JSON.stringify(payload));
  req.emit('end');
  return JSON.parse(await body);
}

describe('documents keep exact rank, weight, and slots on plain queries', () => {
  const plainQuery = 'indigo turbine calibration';

  it('restores routeQuery confidence on plain queries while surfacesFor adds memory', () => {
    const route = routeQuery(plainQuery);
    expect(route.confident).toBe(true);
    expect(route.surfaces).toEqual(['chunks']);
    expect(surfacesFor(route)).toEqual(['chunks', 'memory']);
  });

  it('preserves exact document order and slot count in fuseSurfaces at limit 5 and 10, filling notes only after', () => {
    const route = routeQuery(plainQuery);
    const docs = Array.from({ length: 10 }, (_, i) => ({ id: `doc-${i}` }));
    const notes = Array.from({ length: 3 }, (_, i) => ({ id: `mem-${i}` }));

    for (const limit of [5, 10]) {
      const before = fuseSurfaces([{ surface: 'chunks', items: docs }], route, limit);
      const after = fuseSurfaces(
        [
          { surface: 'chunks', items: docs },
          { surface: 'memory', items: notes },
        ],
        route,
        limit,
      );
      expect(after.map((r) => r.id)).toEqual(before.map((r) => r.id));
    }

    // Fewer documents than limit: documents keep places 0..1 in order, notes fill 2..3.
    const partialDocs = docs.slice(0, 2);
    const beforePartial = fuseSurfaces([{ surface: 'chunks', items: partialDocs }], route, 5);
    const afterPartial = fuseSurfaces(
      [
        { surface: 'chunks', items: partialDocs },
        { surface: 'memory', items: notes.slice(0, 2) },
      ],
      route,
      5,
    );
    expect(afterPartial.slice(0, 2).map((r) => r.id)).toEqual(beforePartial.map((r) => r.id));
    expect(afterPartial.slice(2).map((r) => r.id)).toEqual(['mem-0', 'mem-1']);
  });

  it('prompt hook request (limit:3, abstain:true) keeps exact document hits and never pulls rules', async () => {
    const docs: MockRow[] = [
      { id: 'd0', key: 'doc:h0:0', content: 'indigo turbine alpha', score: 0.9 },
      { id: 'd1', key: 'doc:h1:0', content: 'indigo turbine beta', score: 0.85 },
      { id: 'd2', key: 'doc:h2:0', content: 'indigo turbine gamma', score: 0.8 },
    ];
    const rules: MockRow[] = [
      { id: 'r0', key: 'rule-0', content: 'indigo turbine rule one', score: 0.95 },
      { id: 'r1', key: 'rule-1', content: 'indigo turbine rule two', score: 0.92 },
    ];
    const notes: MockRow[] = [
      { id: 'm0', key: 'note-0', content: 'indigo turbine note one', score: 0.99 },
      { id: 'm1', key: 'note-1', content: 'indigo turbine note two', score: 0.98 },
    ];

    const payload = {
      query: plainQuery,
      namespace: 'knowledge:shared',
      scope: 'project',
      limit: 3,
      abstain: true,
      deadlineMs: 400,
      excludeCaptures: true,
    };

    const callsBaseline: Array<Record<string, unknown>> = [];
    const baseline = await postSearch(
      payload,
      makeBridge({ 'knowledge:shared': docs }, callsBaseline),
    );

    const callsWithNotes: Array<Record<string, unknown>> = [];
    const withNotes = await postSearch(
      payload,
      makeBridge({ 'knowledge:shared': docs, rules, default: notes }, callsWithNotes),
    );

    expect(callsWithNotes.map((c) => c.namespace)).not.toContain('rules');
    expect(withNotes.results.map((r) => r.id)).toEqual(baseline.results.map((r) => r.id));
    expect(withNotes.results.map((r) => r.id)).toEqual(['d0', 'd1', 'd2']);

    // When only 1 document matches, notes fill slots 1..2 after it.
    const callsPartial: Array<Record<string, unknown>> = [];
    const partial = await postSearch(
      payload,
      makeBridge({ 'knowledge:shared': [docs[0]], rules, default: notes }, callsPartial),
    );
    expect(partial.results.map((r) => r.id)).toEqual(['d0', 'm0', 'm1']);
  });

  it('dashboard route (rerank:true, no deadline) keeps exact document order and appends notes only in spare slots', async () => {
    const projDocs: MockRow[] = [
      { id: 'p0', key: 'doc:p0:0', content: 'indigo turbine proj 0', score: 0.9 },
      { id: 'p1', key: 'doc:p1:0', content: 'indigo turbine proj 1', score: 0.8 },
      { id: 'p2', key: 'doc:p2:0', content: 'indigo turbine proj 2', score: 0.7 },
    ];
    const globDocs: MockRow[] = [
      { id: 'g0', key: 'doc:g0:0', content: 'indigo turbine glob 0', score: 0.88 },
      { id: 'g1', key: 'doc:g1:0', content: 'indigo turbine glob 1', score: 0.78 },
    ];
    const rules: MockRow[] = [
      { id: 'r0', key: 'rule-0', content: 'indigo turbine rule', score: 0.95 },
    ];
    const notes: MockRow[] = [
      { id: 'm0', key: 'note-0', content: 'indigo turbine note 0', score: 0.99 },
      { id: 'm1', key: 'note-1', content: 'indigo turbine note 1', score: 0.95 },
    ];

    const payload = {
      query: plainQuery,
      namespace: 'knowledge:shared',
      scope: 'all',
      limit: 5,
      rerank: true,
    };

    const baseline = await postSearch(
      payload,
      makeBridge({ 'knowledge:shared': projDocs, 'knowledge:global': globDocs }, []),
    );
    const withNotes = await postSearch(
      payload,
      makeBridge(
        {
          'knowledge:shared': projDocs,
          'knowledge:global': globDocs,
          rules,
          default: notes,
        },
        [],
      ),
    );

    expect(withNotes.results.map((r) => r.id)).toEqual(baseline.results.map((r) => r.id));

    // Only 2 documents present: they keep places 0..1 in exact baseline order, notes fill places 2..3.
    const partialBase = await postSearch(
      payload,
      makeBridge({ 'knowledge:shared': [projDocs[0]], 'knowledge:global': [globDocs[0]] }, []),
    );
    const partialWithNotes = await postSearch(
      payload,
      makeBridge(
        {
          'knowledge:shared': [projDocs[0]],
          'knowledge:global': [globDocs[0]],
          rules,
          default: notes,
        },
        [],
      ),
    );
    expect(partialWithNotes.results.slice(0, 2).map((r) => r.id)).toEqual(
      partialBase.results.map((r) => r.id),
    );
    expect(partialWithNotes.results.slice(2).map((r) => r.id)).toEqual(['m0', 'm1']);
  });
});
