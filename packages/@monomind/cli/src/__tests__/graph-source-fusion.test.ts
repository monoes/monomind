/**
 * Graph facts pointing at document excerpts (#907): a stated fact lifts the
 * chunk it was read from and is shown on it, and nothing else about the page
 * changes in favour of unverified content.
 */

import { describe, expect, it } from 'vitest';
import { fuseWithLinks, SOURCE_FUSION } from '../memory/graph-source-fusion.js';
import { type FusableResult, fuseSurfaces, routeQuery } from '../memory/query-router.js';
import { seededRandom } from './retrieval-gate/stats.js';

const route = routeQuery('what does checkout depend on');

const doc = (id: string): FusableResult => ({ id, kind: 'excerpt', text: `text ${id}` });
const fact = (id: string, extra: Record<string, unknown> = {}): FusableResult => ({
  id,
  kind: 'triplet',
  source: 'Checkout',
  relation: 'depends_on',
  target: id,
  fact: `Checkout depends on ${id}`,
  method: 'asserted',
  ...extra,
});
const note = (id: string): FusableResult => ({ id, kind: 'rule', text: id });

const lists = (docs: FusableResult[], facts: FusableResult[], rules: FusableResult[] = []) => [
  { surface: 'chunks' as const, items: docs },
  { surface: 'kg' as const, items: facts },
  { surface: 'rules' as const, items: rules },
];
const docs = (n: number) => Array.from({ length: n }, (_, i) => doc(`d${i}`));
const ids = (results: FusableResult[]) => results.map((r) => r.id);
const noLinks = { links: new Map<string, string[]>(), added: [] };

describe('fusing facts with the excerpts they cite', () => {
  it('changes nothing when no fact cites an excerpt', () => {
    const input = lists(docs(10), [fact('a'), fact('b', { method: 'heuristic' })], [note('r')]);
    const out = fuseWithLinks(input, route, 10, noLinks);
    expect(out.results).toEqual(fuseSurfaces(input, route, 10));
    expect(out.graphSources).toBeUndefined();
  });

  it('lifts the cited excerpt and shows the fact on it, not beside it', () => {
    const input = lists(docs(10), [fact('a')]);
    const out = fuseWithLinks(input, route, 10, { links: new Map([['a', ['d7']]]), added: [] });
    // As high as a citation can lift: just under the search's own first half.
    expect(ids(out.results).slice(0, 6)).toEqual(['d0', 'd1', 'd2', 'd3', 'd4', 'd7']);
    expect(out.results[5].relations).toEqual(['Checkout —depends_on→ a (Checkout depends on a)']);
    expect(ids(out.results)).not.toContain('a');
    expect(out.results[5].text).toBe('text d7');
    expect(out.graphSources).toMatchObject({ relations: 1, addedExcerpts: 0 });
    expect(out.graphSources?.relationTokens).toBeGreaterThan(0);
  });

  it('adds a cited excerpt the search missed, no more than the cap', () => {
    const facts = ['a', 'b', 'c', 'd'].map((id) => fact(id));
    const added = ['x0', 'x1', 'x2', 'x3'].map(doc);
    const links = new Map(facts.map((f, i) => [f.id, [`x${i}`]]));
    const out = fuseWithLinks(
      lists(docs(10), facts),
      route,
      10,
      { links, added },
      {
        ...SOURCE_FUSION,
        addWeight: 1,
        maxAdded: 2,
      },
    );
    const joined = ids(out.results).filter((id) => id.startsWith('x'));
    expect(joined).toEqual(['x0', 'x1']);
    expect(out.graphSources?.addedExcerpts).toBe(2);
    // A fact whose excerpt did not join is still its own result.
    expect(ids(out.results)).toEqual(expect.arrayContaining(['c', 'd']));
    expect(out.results).toHaveLength(10);
  });

  it.each([
    ['inferred', { method: 'heuristic' }],
    ['consolidated', { method: 'consolidated' }],
    ['of unknown origin', { method: undefined }],
    ['disputed', { conflict: true }],
    ['closed', { validTo: 5 }],
  ])('never follows a fact that is %s', (_, extra) => {
    const input = lists(docs(6), [fact('a', extra)]);
    const links = new Map([['a', ['d5', 'x']]]);
    const out = fuseWithLinks(input, route, 10, { links, added: [doc('x')] });
    expect(out.results).toEqual(fuseSurfaces(input, route, 10));
  });

  it('keeps a fact as a result while its excerpt misses the page', () => {
    const input = lists(docs(10), [fact('a')]);
    const out = fuseWithLinks(
      input,
      route,
      5,
      { links: new Map([['a', ['d9']]]), added: [] },
      { ...SOURCE_FUSION, boost: 0 },
    );
    expect(ids(out.results)).toContain('a');
    expect(out.results.every((r) => r.relations === undefined)).toBe(true);
  });

  it('caps the relations per excerpt and per answer, and shortens a long one', () => {
    const facts = Array.from({ length: 6 }, (_, i) => fact(`f${i}`, { fact: 'long '.repeat(100) }));
    const links = new Map(facts.map((f) => [f.id, ['d1']]));
    const out = fuseWithLinks(
      lists(docs(3), facts),
      route,
      10,
      { links, added: [] },
      {
        ...SOURCE_FUSION,
        relationsPerExcerpt: 2,
      },
    );
    const hit = out.results.find((r) => r.id === 'd1');
    expect(hit?.relations).toHaveLength(2);
    for (const line of hit?.relations as string[])
      expect(line.length).toBeLessThanOrEqual(SOURCE_FUSION.relationChars);
    // The rest stay as results of their own.
    expect(ids(out.results)).toEqual(expect.arrayContaining(['f2', 'f3']));

    const spread = new Map(facts.map((f, i) => [f.id, [`d${i}`]]));
    const few = fuseWithLinks(
      lists(docs(6), facts),
      route,
      10,
      { links: spread, added: [] },
      {
        ...SOURCE_FUSION,
        maxRelations: 3,
      },
    );
    expect(few.graphSources?.relations).toBe(3);
  });

  it('follows a neighbouring fact to its source without listing it', () => {
    const neighbours = [{ parent: 'a', fact: fact('n'), targets: ['x'] }];
    const input = lists(docs(10), [fact('a')]);
    const out = fuseWithLinks(
      input,
      route,
      10,
      { links: new Map([['a', ['d1']]]), added: [doc('x')], neighbours },
      { ...SOURCE_FUSION, addWeight: 1, neighbourWeight: 1 },
    );
    const hit = out.results.find((r) => r.id === 'x');
    expect(hit?.relations).toEqual(['Checkout —depends_on→ n (Checkout depends on n)']);
    expect(ids(out.results)).not.toContain('n');
    expect(out.graphSources).toMatchObject({ relations: 2, addedExcerpts: 1 });

    const none = fuseWithLinks(
      input,
      route,
      10,
      { links: new Map(), added: [doc('x')], neighbours },
      { ...SOURCE_FUSION, neighbourWeight: 0 },
    );
    expect(none.results).toEqual(fuseSurfaces(input, route, 10));
  });

  it.each([
    ['an inferred neighbour', fact('a'), fact('n', { method: 'heuristic' })],
    ['a closed neighbour', fact('a'), fact('n', { validTo: 1 })],
    ['a neighbour of an inferred fact', fact('a', { method: 'heuristic' }), fact('n')],
    ['a neighbour of a fact not asked for', fact('b'), fact('n')],
  ])('does not follow %s', (_, parent, neighbour) => {
    const input = lists(docs(6), [parent.id === 'b' ? fact('a') : parent]);
    const out = fuseWithLinks(input, route, 10, {
      links: new Map(),
      added: [doc('x')],
      neighbours: [{ parent: parent.id, fact: neighbour, targets: ['x'] }],
    });
    expect(out.results).toEqual(fuseSurfaces(input, route, 10));
  });

  it("keeps the search's top documents first, whatever the graph cites", () => {
    const facts = ['a', 'b', 'c'].map((id) => fact(id));
    const links = new Map([
      ['a', ['x0']],
      ['b', ['d8']],
      ['c', ['x1']],
    ]);
    const options = { ...SOURCE_FUSION, boost: 5, addWeight: 5, keepShare: 0.4 };
    const added = ['x0', 'x1'].map(doc);
    const out = fuseWithLinks(lists(docs(10), facts), route, 10, { links, added }, options);
    const page = ids(out.results);
    expect(page.slice(0, 4)).toEqual(['d0', 'd1', 'd2', 'd3']);
    expect(page.slice(4, 7).sort()).toEqual(['d8', 'x0', 'x1']);
    expect(out.graphSources).toMatchObject({ relations: 3, addedExcerpts: 2 });
  });

  it('never shows another result that was hidden, or higher than it was', () => {
    const next = seededRandom(907);
    const pick = (n: number) => Math.floor(next() * n);
    for (let run = 0; run < 500; run++) {
      const found = docs(pick(12));
      const facts = Array.from({ length: pick(7) }, (_, i) =>
        fact(`f${i}`, next() < 0.5 ? {} : { method: 'heuristic' }),
      );
      const rules = Array.from({ length: pick(4) }, (_, i) => note(`r${i}`));
      const added = Array.from({ length: pick(4) }, (_, i) => doc(`x${i}`));
      const targets = [...found, ...added].map((d) => d.id);
      const links = new Map(
        facts
          .filter(() => targets.length > 0 && next() < 0.8)
          .map((f) => [f.id, [targets[pick(targets.length)]]]),
      );
      const limit = 1 + pick(12);
      const input = lists(found, facts, rules);
      const before = ids(fuseSurfaces(input, route, limit));
      const neighbours = facts
        .filter(() => targets.length > 0 && next() < 0.4)
        .map((f, i) => ({
          parent: f.id,
          fact: fact(`n${i}`),
          targets: [targets[pick(targets.length)]],
        }));
      const after = fuseWithLinks(input, route, limit, { links, added, neighbours });
      const page = ids(after.results);
      expect(page.length).toBeLessThanOrEqual(limit);
      expect(new Set(page).size).toBe(page.length);
      const documents = new Set(targets);
      const others = (list: string[]) => list.filter((id) => !documents.has(id));
      for (const id of others(page)) {
        expect(before, `run ${run}: ${id} appeared`).toContain(id);
        // It moves up only when there are not enough documents to stay above it.
        const above = page.slice(0, page.indexOf(id)).length;
        const docsOnPage = page.filter((x) => documents.has(x)).length;
        const aboveDocs = page.slice(0, page.indexOf(id)).filter((x) => documents.has(x)).length;
        if (aboveDocs < docsOnPage)
          expect(above, `run ${run}: ${id} moved up`).toBeGreaterThanOrEqual(before.indexOf(id));
      }
    }
  });

  it('never lets a fallback note evict a graph-cited excerpt, filling only spare slots after them', () => {
    const graphAndHistory = routeQuery('previous queue depends on redis');
    const found = docs(3); // d0, d1, d2
    const facts = [fact('f0')];
    const added = [doc('x0'), doc('x1')];
    const links = new Map([['f0', ['x0', 'x1']]]);
    const baseLists = [
      { surface: 'chunks' as const, items: found },
      { surface: 'kg' as const, items: facts },
    ];
    const withFallback = [
      ...baseLists,
      { surface: 'memory' as const, items: [note('def0')], fallback: true },
    ];

    // Limit 5: plain has 3 docs + 1 fact = 4 (< 5), so fallback enters plain,
    // but once f0 brings in two cited excerpts (x0, x1) all 5 slots belong to
    // retrieved + cited excerpts; fallback must not evict x1.
    const base5 = fuseWithLinks(baseLists, graphAndHistory, 5, { links, added });
    const after5 = fuseWithLinks(withFallback, graphAndHistory, 5, { links, added });
    expect(ids(after5.results)).toEqual(ids(base5.results));
    expect(ids(after5.results)).toContain('x0');
    expect(ids(after5.results)).toContain('x1');
    expect(ids(after5.results)).not.toContain('def0');
    expect(after5.graphSources?.addedExcerpts).toBe(2);

    // Limit 6: 5 primary items keep exact slots 0..4; fallback note fills the free 6th slot.
    const base6 = fuseWithLinks(baseLists, graphAndHistory, 6, { links, added });
    const after6 = fuseWithLinks(withFallback, graphAndHistory, 6, { links, added });
    expect(ids(after6.results).slice(0, 5)).toEqual(ids(base6.results));
    expect(ids(after6.results)[5]).toBe('def0');
  });
});
