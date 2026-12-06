/**
 * #899: the excerpt cut from a stored chunk, and the warm search endpoint's
 * deadline. Pure functions and a fake bridge: no store, no model.
 */

import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { STALE_NOTICE } from '../knowledge/document-stale.js';
import { excerptForHit, queryExcerpt, stripFrontmatter, stripHtml } from '../knowledge/excerpt.js';
import { handleOrgKnowledgeRoutes } from '../ui/routes-org-knowledge.mjs';

const filler = (n: number) =>
  Array.from({ length: n }, (_, i) => `Step ${i} of the nightly backup job is reviewed.`).join(' ');

describe('queryExcerpt (#899)', () => {
  const raw = `${filler(30)} The nightly backup bucket is named qx-7731. ${filler(5)}\n`;
  const chunk = `§ Ops · Backups\nA summary every later chunk repeats.\n${raw}`;
  const tags = [`span:2800-${2800 + raw.length}`];
  const query = 'what is the name of the nightly backup bucket';

  it.each([160, 500])('cuts %i characters around the matched passage', (maxChars) => {
    const [section, ...body] = queryExcerpt(query, chunk, tags, { maxChars }).split('\n');
    expect(section).toBe('§ Ops · Backups');
    expect(body.join('\n')).toContain('qx-7731');
    expect(body.join('\n').length).toBeLessThanOrEqual(maxChars);
  });

  it('keeps section line and passage inside one bound when asked to', () => {
    const out = queryExcerpt(query, chunk, tags, { maxChars: 500, sectionCounts: true });
    expect(out.length).toBeLessThanOrEqual(500);
  });

  it('drops the enrichment summary by the stored span', () => {
    const head = queryExcerpt('unrelated words', chunk, tags, { maxChars: 500 });
    expect(head).not.toContain('A summary every later chunk repeats');
    expect(head.split('\n')[1]).toMatch(/^Step 0 /);
  });

  it('keeps every line but the section one when there is no span', () => {
    expect(queryExcerpt('x', '§ T\nfirst line\nsecond', [], { maxChars: 500 })).toBe(
      '§ T\nfirst line\nsecond',
    );
  });

  it('finds the end of a long text', () => {
    const text = `${filler(40)} The rollback owner is Dana.`;
    const out = queryExcerpt('rollback owner', text, [], { maxChars: 160, singleLine: true });
    expect(out).toContain('The rollback owner is Dana.');
    expect(out.length).toBeLessThanOrEqual(160);
  });

  it('removes frontmatter and HTML from the head of a document', () => {
    const doc =
      '---\ntitle: Orbit\n---\n<p align="center"><img src="x.svg" alt="a > b"></p>\n' +
      '<!-- hidden note -->\n\n# Orbit\n\nOrbit keeps logs.\n';
    expect(
      queryExcerpt('logs', `§ orbit\n${doc}`, [`span:0-${doc.length}`], { maxChars: 500 }),
    ).toBe('§ orbit\n# Orbit\n\nOrbit keeps logs.');
  });

  it('keeps markup written as code, generics and a thematic break', () => {
    const text = 'Use the `<div>` element with Map<string, T>.\n\n```html\n<p>kept</p>\n```';
    expect(stripHtml(text)).toBe(text);
    expect(stripFrontmatter('---\nA note between two rules.\n---\ntext')).toContain('A note');
  });

  it('removes comments and scripts that are never closed', () => {
    expect(stripHtml('a <!-- b c').trim()).toBe('a');
    expect(stripHtml('a <script>b()').trim()).toBe('a');
  });

  const reading = (content: string, tags: string[]) => ({
    bridgeGetEntry: async () => ({ entry: { content, tags } }),
  });

  it("cites by the hit's tags, which name a document that is still indexed", async () => {
    const hit = { key: 'doc:h:0', content: 'the text', tags: ['src:/moved/to.md'] };
    const stored = reading('the text', ['src:/old/path.md']);
    await expect(
      excerptForHit(stored, 'text', hit, { namespace: 'knowledge:shared', maxChars: 500 }),
    ).resolves.toEqual({ text: 'the text', tags: ['src:/moved/to.md'] });
  });

  it('uses the stored tags when the hit carries none', async () => {
    const hit = { key: 'doc:h:0', content: 'the text', tags: [] };
    await expect(
      excerptForHit(reading('the text', ['src:/a.md']), 'text', hit, {
        namespace: 'knowledge:shared',
        maxChars: 500,
      }),
    ).resolves.toEqual({ text: 'the text', tags: ['src:/a.md'] });
  });

  it.each([true, false])(
    'keeps the stale notice whole in front of the excerpt (entry read: %s)',
    async (readable) => {
      const stored = `§ Ops\n${filler(30)} The rollback owner is Dana.`;
      const tags = ['src:/a.md', 'stale:unreadable'];
      const hit = { key: 'doc:h:0', content: `${STALE_NOTICE}${stored.slice(0, 500)}`, tags };
      const bridge = readable ? reading(stored, ['src:/a.md']) : {};
      const { text } = await excerptForHit(bridge, 'rollback owner', hit, {
        namespace: 'knowledge:shared',
        maxChars: 160,
        singleLine: true,
      });
      expect(text.startsWith(`${STALE_NOTICE}§ Ops\n`)).toBe(true);
      expect(text.match(/\[stale: /g)).toHaveLength(1);
      if (readable) expect(text).toContain('The rollback owner is Dana.');
    },
  );

  it('falls back to what the hit holds when the entry cannot be read', async () => {
    const hit = { key: 'doc:h:0', content: 'the head', tags: ['src:/a.md'] };
    await expect(
      excerptForHit({}, 'head', hit, { namespace: 'knowledge:shared', maxChars: 500 }),
    ).resolves.toEqual({ text: 'the head', tags: ['src:/a.md'] });
  });
});

describe('POST /api/knowledge/search under a deadline (#899)', () => {
  const row = (key: string) => ({ id: key, key, content: key, score: 0.9, tags: [] });

  async function post(
    search: (namespace: string, skipRerank?: boolean, deadlineAt?: number) => Promise<unknown>,
    body: Record<string, unknown>,
  ) {
    const bridge = {
      bridgeSearchEntries: async (o: {
        namespace: string;
        skipRerank?: boolean;
        deadlineAt?: number;
      }) => search(o.namespace, o.skipRerank, o.deadlineAt),
    };
    const req = new PassThrough() as PassThrough & { method: string };
    req.method = 'POST';
    const answer = new Promise<string>((resolve) => {
      void handleOrgKnowledgeRoutes(
        req,
        { writeHead: () => {}, end: resolve },
        '/api/knowledge/search',
        null,
        { _getKnowledgeBridge: async () => bridge },
      );
    });
    req.end(JSON.stringify(body));
    return JSON.parse(await answer) as { results: Array<{ key: string }>; partial?: string[] };
  }

  // Routed to rules, memory and documents.
  const query = 'what is the rule we always follow, as decided last time';

  it('answers with the documents when another surface overruns, and says so', async () => {
    const reranked: Array<boolean | undefined> = [];
    const data = await post(
      async (namespace, skipRerank) => {
        reranked.push(skipRerank);
        if (namespace === 'rules') await new Promise(() => {});
        return { success: true, results: [row(namespace)], searchMethod: 'semantic' };
      },
      { query, deadlineMs: 200 },
    );
    expect(data.results.map((r) => r.key)).toContain('knowledge:shared');
    expect(data.partial).toContain('rules');
    expect(reranked.every((skip) => skip === true)).toBe(true);
  });

  it('names the documents when they do not arrive in time', async () => {
    const data = await post(() => new Promise(() => {}), { query, deadlineMs: 100 });
    expect(data.results).toEqual([]);
    expect(data.partial).toContain('documents');
  });

  it('keeps what a document search found by its deadline, and says it stopped', async () => {
    const deadlines: Array<number | undefined> = [];
    const sent = Date.now();
    const data = await post(
      async (namespace, _skip, deadlineAt) => {
        const documents = namespace === 'knowledge:shared';
        if (documents) deadlines.push(deadlineAt);
        return {
          success: true,
          results: [row(namespace)],
          ...(documents ? { partial: true } : {}),
        };
      },
      { query, deadlineMs: 400 },
    );
    expect(data.results.map((r) => r.key)).toContain('knowledge:shared');
    expect(data.partial).toContain('documents');
    expect(deadlines).toHaveLength(1);
    expect(Number(deadlines[0]) - sent).toBeGreaterThanOrEqual(400);
    expect(Number(deadlines[0]) - sent).toBeLessThan(500);
  });

  it('waits for every surface without a deadline', async () => {
    const data = await post(async (namespace) => ({ success: true, results: [row(namespace)] }), {
      query,
      limit: 10,
    });
    expect(data.partial).toBeUndefined();
    expect(data.results.map((r) => r.key)).toContain('rules');
  });
});
