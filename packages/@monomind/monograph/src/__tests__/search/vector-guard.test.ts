/**
 * #886 follow-up: with an embedding model, plain cross-package and docstring
 * questions ranked worse than with keyword search alone. When keyword search is
 * already confident the vector lane is skipped (and the query is not embedded).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Embedder } from '../../embeddings/store.js';
import { keywordIsConfident, searchGraphFused } from '../../search/fused-search.js';
import type { GraphSearchResult } from '../../search/hybrid-query.js';

const hoisted = vi.hoisted(() => ({
  lexical: [] as unknown[],
  semantic: [] as unknown[],
}));

vi.mock('../../search/hybrid-query.js', async (original) => ({
  ...(await original<typeof import('../../search/hybrid-query.js')>()),
  searchGraph: () => hoisted.lexical,
}));
vi.mock('../../embeddings/store.js', async (original) => ({
  ...(await original<typeof import('../../embeddings/store.js')>()),
  semanticSearch: () => hoisted.semantic,
}));

const hit = (
  id: string,
  name: string,
  relevance: number,
  label = 'Function',
): GraphSearchResult => ({
  id,
  name,
  normLabel: name.toLowerCase(),
  filePath: `src/${name}`,
  label,
  relevance,
  startLine: 1,
  endLine: 9,
  matchStrategy: 'fts',
});

const semanticHit = (id: string, name: string) => ({
  id,
  name,
  normLabel: name.toLowerCase(),
  filePath: `src/${name}`,
  label: 'Function',
  startLine: 1,
  endLine: 9,
  similarity: 0.9,
});

const QUESTION = 'split the markdown file into sections keyed by heading path';

describe('keywordIsConfident', () => {
  it('trusts a long question whose best hit leads both the name and the body lanes', () => {
    expect(keywordIsConfident(QUESTION, [hit('a', 'splitSections', 1.45)])).toBe(true);
  });

  it('does not trust one whose best hit is only on one lane (relevance below 1.4)', () => {
    expect(keywordIsConfident(QUESTION, [hit('a', 'splitSections', 1.39)])).toBe(false);
  });

  it('does not trust a short question, whose words the embedding handles better', () => {
    expect(
      keywordIsConfident('split markdown into sections', [hit('a', 'splitSections', 1.5)]),
    ).toBe(false);
  });

  it('trusts a name that is the very symbol or file typed', () => {
    expect(keywordIsConfident('splitSections', [hit('a', 'splitSections', 1.9)])).toBe(true);
    expect(keywordIsConfident('FTS-store', [hit('f', 'fts-store.ts', 2.7, 'File')])).toBe(true);
  });

  it('does not trust a name that merely contains the one typed', () => {
    expect(keywordIsConfident('split', [hit('a', 'splitSections', 1.9)])).toBe(false);
  });

  it('trusts nothing when keyword search found nothing', () => {
    expect(keywordIsConfident(QUESTION, [])).toBe(false);
    expect(keywordIsConfident('splitSections', [])).toBe(false);
  });
});

describe('searchGraphFused with a confident keyword search', () => {
  let embedQuery: ReturnType<typeof vi.fn>;
  let embedder: Embedder;

  beforeEach(() => {
    embedQuery = vi.fn(async () => new Float32Array(4));
    embedder = { model: 'toy', dim: 4, embedPassages: async () => [], embedQuery };
    hoisted.semantic = [semanticHit('z', 'unrelatedThing'), semanticHit('y', 'otherThing')];
  });

  afterEach(() => {
    delete process.env.MONOGRAPH_VECTOR_GUARD;
  });

  const lexical = () => [
    hit('a', 'splitSections', 1.45),
    hit('b', 'sectionHeadings', 1.3),
    hit('c', 'parseHeading', 1.2),
  ];

  it('returns the keyword ranking and never embeds the query', async () => {
    hoisted.lexical = lexical();

    const found = await searchGraphFused(undefined as never, QUESTION, { limit: 3, embedder });

    expect(found.map((r) => r.id)).toEqual(['a', 'b', 'c']);
    expect(embedQuery).not.toHaveBeenCalled();
  });

  it('still fuses the vector lane when keyword search is not confident', async () => {
    hoisted.lexical = [hit('a', 'splitSections', 1.2), hit('b', 'sectionHeadings', 1.1)];

    const found = await searchGraphFused(undefined as never, QUESTION, { limit: 5, embedder });

    expect(embedQuery).toHaveBeenCalledOnce();
    expect(found.map((r) => r.id)).toContain('z');
  });

  it('is switched off by vectorGuard: false', async () => {
    hoisted.lexical = lexical();

    const found = await searchGraphFused(undefined as never, QUESTION, {
      limit: 5,
      embedder,
      vectorGuard: false,
    });

    expect(embedQuery).toHaveBeenCalledOnce();
    expect(found.map((r) => r.id)).toContain('z');
  });

  it('is switched off by MONOGRAPH_VECTOR_GUARD=0', async () => {
    hoisted.lexical = lexical();
    process.env.MONOGRAPH_VECTOR_GUARD = '0';

    await searchGraphFused(undefined as never, QUESTION, { limit: 5, embedder });

    expect(embedQuery).toHaveBeenCalledOnce();
  });

  it('keeps an exact name first and skips the embedding for it', async () => {
    hoisted.lexical = [hit('a', 'splitSections', 1.94), hit('b', 'splitSectionsAll', 1.93)];

    const found = await searchGraphFused(undefined as never, 'splitSections', {
      limit: 5,
      embedder,
    });

    expect(found[0].id).toBe('a');
    expect(embedQuery).not.toHaveBeenCalled();
  });
});
