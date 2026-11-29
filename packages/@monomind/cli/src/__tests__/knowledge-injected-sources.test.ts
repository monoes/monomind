/**
 * Which stored sources the prompt hook injects, end to end: real ingest, the
 * warm search endpoint and the real hook. Captured web pages stay out unless
 * the project opts in. Fake embedder: no model, no network.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { ingestDocument } from '../knowledge/document-pipeline.js';
import { handleOrgKnowledgeRoutes } from '../ui/routes-org-knowledge.mjs';
import { startEndpoint, withHook } from './retrieval-gate/hook-driver.js';
import { type GateStore, ingestText, useMode, withStore } from './retrieval-gate/store.js';

vi.mock('../utils/transformers-loader.js', async (original) => {
  const actual = await original<typeof import('../utils/transformers-loader.js')>();
  const { fakeTransformers } = await import('./retrieval-gate/fake-embedder.js');
  return { ...actual, loadTransformers: async () => fakeTransformers() };
});

const PAGE = 'https://example.invalid/orbit-retention';
const QUERY = 'how long does Orbit keep audit logs';

/** A captured page and, unless left out, a local document on the same subject. */
async function seed(store: GateStore, opts: { notes?: boolean } = {}): Promise<void> {
  await useMode('semantic');
  if (opts.notes !== false)
    await ingestText(store, 'notes.md', '# Notes\n\nOrbit keeps audit logs for 400 days.\n');
  const dir = path.join(store.root, 'capture-1');
  fs.mkdirSync(dir);
  fs.writeFileSync(
    path.join(dir, 'meta.json'),
    JSON.stringify({ url: PAGE, capturedAt: '2026-11-01T00:00:00Z', source: 'extension' }),
  );
  const page = path.join(dir, 'readable.md');
  fs.writeFileSync(page, '# Orbit page\n\nOrbit audit logs are kept for marker-7731 days.\n');
  expect((await ingestDocument(page, 'shared', store.root)).chunksIndexed).toBeGreaterThan(0);
}

async function inject(store: GateStore, config: Record<string, unknown>): Promise<string> {
  fs.writeFileSync(
    path.join(store.root, '.monomind', 'second-brain.json'),
    // The score floor is calibrated for the real model.
    JSON.stringify({ relevanceFloor: 0, ...config }),
  );
  return withHook(store, async (submit) => {
    let output = '';
    for (let i = 0; i < 20 && !output.includes('Second Brain document store'); i++)
      output = await submit(QUERY, `sources-${i}`);
    return output;
  });
}

describe('sources of injected excerpts', () => {
  it('leaves a captured page out of the prompt by default', { timeout: 60_000 }, async () => {
    await withStore(async (store) => {
      await seed(store);
      const output = await inject(store, {});
      expect(output).toContain('400 days');
      expect(output).toContain('· document]');
      expect(output).not.toContain('marker-7731');
    });
  });

  it('injects it, labelled with its address, when the project opts in', {
    timeout: 60_000,
  }, async () => {
    await withStore(async (store) => {
      await seed(store, { notes: false });
      const output = await inject(store, { injectCaptures: true });
      expect(output).toMatch(/<knowledge-data id="[0-9a-f]{12}">/);
      const captured = output.split('\n').find((line) => line.includes('marker-7731'));
      expect(captured ?? output).toContain(`web capture from ${PAGE}`);
    });
  });

  it('answers a search with captures unless the request leaves them out', {
    timeout: 60_000,
  }, async () => {
    await withStore(async (store) => {
      await seed(store);
      const endpoint = await startEndpoint();
      const search = async (body: Record<string, unknown>) => {
        const res = await fetch(`${endpoint.url}/api/knowledge/search`, {
          method: 'POST',
          body: JSON.stringify({ query: QUERY, limit: 5, ...body }),
        });
        return ((await res.json()) as { results: Array<{ capture?: { url?: string } }> }).results;
      };
      try {
        const all = await search({});
        expect(all.find((r) => r.capture)?.capture?.url).toBe(PAGE);
        const without = await search({ excludeCaptures: true });
        expect(without.length).toBeGreaterThan(0);
        expect(JSON.stringify(without)).not.toContain('marker-7731');
      } finally {
        endpoint.close();
      }
    });
  });

  it('still finds a document that ranks below several captured notes', async () => {
    const rows = [1, 2, 3, 4, 5].map((n) => `highlight:page:${n}`).concat('note:local');
    const bridge = {
      bridgeSearchEntries: async ({ limit }: { limit: number }) => ({
        success: true,
        results: rows
          .slice(0, limit)
          .map((key) => ({ id: key, key, content: key, score: 0.9, tags: [] })),
      }),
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
    req.end(JSON.stringify({ query: QUERY, scope: 'project', excludeCaptures: true }));
    const data = JSON.parse(await answer) as { results: Array<{ key: string }> };
    expect(data.results.map((r) => r.key).filter((k) => !k.startsWith('kg:'))).toContain(
      'note:local',
    );
  });
});
