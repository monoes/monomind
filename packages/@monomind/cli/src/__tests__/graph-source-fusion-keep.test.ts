/**
 * A guard on the shipped `SOURCE_FUSION` defaults (#907): however strongly the
 * graph cites other chunks, the search's own first documents keep the first
 * `keepShare` of the page. On the golden set over a populated graph, letting
 * citations pass them cost the search its own top results (retrieval-ab/
 * golden-graph.ab.ts); that run takes minutes and a model, this one neither.
 */

import { describe, expect, it } from 'vitest';
import { fuseWithLinks, SOURCE_FUSION } from '../memory/graph-source-fusion.js';
import { type FusableResult, routeQuery } from '../memory/query-router.js';

const route = routeQuery('what does checkout depend on');
const LIMIT = 10;
/** Half of the page, written out so that a changed default cannot move it. */
const kept = 5;

const doc = (id: string): FusableResult => ({ id, kind: 'excerpt', text: `text ${id}` });
const fact = (id: string): FusableResult => ({
  id,
  kind: 'triplet',
  source: 'Checkout',
  relation: 'depends_on',
  target: id,
  fact: `Checkout depends on ${id}`,
  method: 'asserted',
});
const ids = (results: FusableResult[]) => results.map((r) => r.id);

describe('the shipped graph-citation fusion keeps the search its own first documents', () => {
  const retrieved = Array.from({ length: LIMIT }, (_, i) => doc(`d${i}`));
  // Every fact cites a chunk far down the list or one the search missed, and
  // the weights are large enough that, unprotected, they would sort first.
  const cited = ['d9', 'd8', 'd7', 'x0', 'x1', 'x2'];
  const facts = cited.map((_, i) => fact(`f${i}`));
  const links = new Map(cited.map((target, i) => [`f${i}`, [target]]));
  const added = ['x0', 'x1', 'x2'].map(doc);
  const strong = { ...SOURCE_FUSION, boost: 100, addWeight: 100 };
  const input = [
    { surface: 'chunks' as const, items: retrieved },
    { surface: 'kg' as const, items: facts },
  ];

  it('holds half the page by default', () => {
    expect(SOURCE_FUSION.keepShare).toBe(0.5);
  });

  it("leaves the search's first documents in their places on the shipped defaults", () => {
    const out = fuseWithLinks(input, route, LIMIT, { links, added }, strong);
    const page = ids(out.results);
    expect(page.slice(0, kept)).toEqual(retrieved.slice(0, kept).map((d) => d.id));
    // The citations do act below the protected places.
    expect(page.slice(kept)).toEqual(expect.arrayContaining(['d9']));
    expect(out.graphSources?.relations).toBeGreaterThan(0);
  });

  it('would push them off the page with keepShare 0', () => {
    const out = fuseWithLinks(input, route, LIMIT, { links, added }, { ...strong, keepShare: 0 });
    expect(ids(out.results).slice(0, kept)).not.toEqual(retrieved.slice(0, kept).map((d) => d.id));
  });
});
