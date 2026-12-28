import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { searchDocCommand } from '../commands/doc-search.js';
import { ingestDocument } from '../knowledge/document-pipeline.js';
import { knowledgeTools } from '../mcp-tools/knowledge-tools.js';
import type { MCPToolResult } from '../mcp-tools/types.js';
import { bridgeStoreEntry, shutdownBridge } from '../memory/memory-bridge.js';
import { fuseSurfaces, routeQuery, rrfFuse } from '../memory/query-router.js';
import { handleOrgKnowledgeRoutes } from '../ui/routes-org-knowledge.mjs';

const HISTORY_QUERIES = [
  'what was decided about falcon telemetry',
  'history of falcon telemetry',
  'last time falcon telemetry ran',
  'previous falcon telemetry setup',
  'earlier falcon telemetry outcome',
  'what we learned about falcon telemetry',
];

describe('history queries keep origin/main order for documents and patterns; default fills only free slots', () => {
  const origCwd = process.cwd();
  const origMmCwd = process.env.MONOMIND_CWD;
  const origBrain = process.env.MONOMIND_GLOBAL_BRAIN_DIR;
  let root = '';
  let brain = '';

  beforeAll(async () => {
    root = fs.realpathSync(fs.mkdtempSync(join(os.tmpdir(), 'mm-history-order-')));
    brain = join(root, 'brain');
    fs.mkdirSync(join(root, '.monomind'), { recursive: true });
    fs.mkdirSync(brain, { recursive: true });
    process.env.MONOMIND_CWD = root;
    process.env.MONOMIND_GLOBAL_BRAIN_DIR = brain;
    process.chdir(root);

    // 4 matching documents
    for (let i = 0; i < 4; i++) {
      const file = join(root, `falcon-doc-${i}.md`);
      fs.writeFileSync(
        file,
        `Falcon telemetry handbook chapter ${i}: decided history last time previous earlier learned setup outcome.\n`,
      );
      const res = await ingestDocument(file, 'shared', root);
      expect(res.error).toBeUndefined();
    }

    // 2 matching pattern entries (the memory surface on origin/main)
    for (let i = 0; i < 2; i++) {
      const res = await bridgeStoreEntry({
        key: `pat-falcon-${i}`,
        value: `Pattern ${i}: falcon telemetry decided history last time previous earlier learned setup outcome`,
        namespace: 'patterns',
      });
      expect(res?.success).toBe(true);
    }

    // 2 matching default-namespace notes (new namespace searched by memory surface)
    for (let i = 0; i < 2; i++) {
      const res = await bridgeStoreEntry({
        key: `def-falcon-${i}`,
        value: `Default note ${i}: falcon telemetry decided history last time previous earlier learned setup outcome`,
        namespace: 'default',
      });
      expect(res?.success).toBe(true);
    }
  });

  afterAll(async () => {
    await shutdownBridge();
    process.chdir(origCwd);
    if (origMmCwd === undefined) delete process.env.MONOMIND_CWD;
    else process.env.MONOMIND_CWD = origMmCwd;
    if (origBrain === undefined) delete process.env.MONOMIND_GLOBAL_BRAIN_DIR;
    else process.env.MONOMIND_GLOBAL_BRAIN_DIR = origBrain;
  });

  it.each(HISTORY_QUERIES)(
    'MCP knowledge_search and doc search preserve documents+patterns order for "%s" and append default only in free slots',
    async (query) => {
      const route = routeQuery(query);
      expect(route.confident).toBe(true);
      expect(route.surfaces).toEqual(['memory']);

      const searchTool = knowledgeTools.find((t) => t.name === 'knowledge_search')!;

      // Tight page (limit 5): 4 docs + 2 patterns already fill all 5 slots -> 0 default notes may displace them.
      const mcpTight = JSON.parse(
        String(
          (
            (await searchTool.handler(
              { query, store: 'project', limit: 5 },
              {} as never,
            )) as MCPToolResult
          ).content[0].text,
        ),
      ) as { results: Array<{ kind: string; key?: string; id?: string }> };

      expect(mcpTight.results).toHaveLength(5);
      // Compare exact order against origin/main fusion of chunks + patterns only:
      // 2 patterns (routed memory, capped at floor(5/2)=2) followed by 3 documents.
      expect(mcpTight.results.slice(0, 2).every((r) => r.key?.startsWith('pat-falcon-'))).toBe(
        true,
      );
      expect(mcpTight.results.slice(2).every((r) => r.kind === 'excerpt')).toBe(true);
      expect(mcpTight.results.some((r) => r.key?.startsWith('def-falcon-'))).toBe(false);

      // Spacious page (limit 10): 4 docs + 2 patterns keep slots 0..5 (exact origin/main order);
      // default notes fill free slots 6..7 after them.
      const mcpWide = JSON.parse(
        String(
          (
            (await searchTool.handler(
              { query, store: 'project', limit: 10 },
              {} as never,
            )) as MCPToolResult
          ).content[0].text,
        ),
      ) as { results: Array<{ kind: string; key?: string; id?: string }> };

      const baselineWide = fuseSurfaces(
        [
          {
            surface: 'chunks',
            items: mcpWide.results.filter((r) => r.kind === 'excerpt').map((r) => ({ id: r.id! })),
          },
          {
            surface: 'memory',
            items: mcpWide.results
              .filter((r) => r.key?.startsWith('pat-falcon-'))
              .map((r) => ({ id: r.id! })),
          },
        ],
        route,
        10,
      );
      expect(mcpWide.results.slice(0, 6).map((r) => r.id)).toEqual(baselineWide.map((r) => r.id));
      expect(
        mcpWide.results
          .slice(6)
          .map((r) => r.key)
          .sort(),
      ).toEqual(['def-falcon-0', 'def-falcon-1']);

      // CLI doc search matches the exact same contract.
      const cliTight = await searchDocCommand.action!({
        args: [],
        flags: { query, store: 'project', limit: 5, json: true },
        cwd: root,
      } as never);
      const cliTightRows = (cliTight?.data ?? []) as Array<{ kind: string; key?: string }>;
      expect(cliTightRows).toHaveLength(5);
      expect(cliTightRows.slice(0, 2).every((r) => r.key?.startsWith('pat-falcon-'))).toBe(true);
      expect(cliTightRows.slice(2).every((r) => r.kind === 'excerpt')).toBe(true);
      expect(cliTightRows.some((r) => r.key?.startsWith('def-falcon-'))).toBe(false);
    },
  );

  it('dashboard route preserves origin/main order of docs+patterns for all 6 history queries and fills free slots with default', async () => {
    const emptyProj = fs.realpathSync(fs.mkdtempSync(join(os.tmpdir(), 'mm-dash-empty-')));
    const prevClaudeDir = process.env.CLAUDE_PROJECT_DIR;
    process.env.CLAUDE_PROJECT_DIR = emptyProj;
    try {
      const docs = [
        {
          id: 'd0',
          key: 'doc:h0:0',
          content: 'falcon doc 0',
          score: 0.9,
          method: 'keyword',
          coverage: 1,
        },
        {
          id: 'd1',
          key: 'doc:h1:0',
          content: 'falcon doc 1',
          score: 0.85,
          method: 'keyword',
          coverage: 1,
        },
        {
          id: 'd2',
          key: 'doc:h2:0',
          content: 'falcon doc 2',
          score: 0.8,
          method: 'keyword',
          coverage: 1,
        },
      ];
      const patterns = [
        {
          id: 'p0',
          key: 'pat-0',
          content: 'falcon pat 0',
          score: 0.9,
          method: 'keyword',
          coverage: 1,
        },
        {
          id: 'p1',
          key: 'pat-1',
          content: 'falcon pat 1',
          score: 0.8,
          method: 'keyword',
          coverage: 1,
        },
      ];
      const defaults = [
        {
          id: 'def0',
          key: 'def-0',
          content: 'falcon def 0',
          score: 0.99,
          method: 'keyword',
          coverage: 1,
        },
        {
          id: 'def1',
          key: 'def-1',
          content: 'falcon def 1',
          score: 0.98,
          method: 'keyword',
          coverage: 1,
        },
      ];
      const bridge = {
        bridgeSearchEntries: async (opts: Record<string, unknown>) => {
          const ns = String(opts.namespace ?? '');
          const rows =
            ns === 'knowledge:shared'
              ? docs
              : ns === 'patterns'
                ? patterns
                : ns === 'default'
                  ? defaults
                  : [];
          return {
            success: true,
            searchMethod: 'keyword',
            results: rows.slice(0, Number(opts.limit ?? 10)),
          };
        },
      };
      const post = async (query: string, limit: number) => {
        const req = Object.assign(new EventEmitter(), { method: 'POST' });
        let done!: (s: string) => void;
        const body = new Promise<string>((r) => {
          done = r;
        });
        const res = { writeHead: () => {}, end: (s: string) => done(s) };
        await handleOrgKnowledgeRoutes(req, res, '/api/knowledge/search', null, {
          _getKnowledgeBridge: async () => bridge,
        });
        req.emit('data', JSON.stringify({ query, scope: 'project', limit }));
        req.emit('end');
        return JSON.parse(await body) as { results: Array<{ id: string }> };
      };

      const baselineTight = rrfFuse(
        [
          docs.map((r) => ({ id: r.id, key: r.key, importance: 0.6 })),
          patterns.map((r) => ({ id: r.id, key: r.key })),
        ],
        4,
      ).map((r) => r.id);

      const baselineWide = rrfFuse(
        [
          docs.map((r) => ({ id: r.id, key: r.key, importance: 0.6 })),
          patterns.map((r) => ({ id: r.id, key: r.key })),
        ],
        7,
      ).map((r) => r.id);

      for (const query of HISTORY_QUERIES) {
        const tight = await post(query, 4);
        expect(
          tight.results.map((r) => r.id),
          query,
        ).toEqual(baselineTight);

        const wide = await post(query, 7);
        expect(
          wide.results.slice(0, 5).map((r) => r.id),
          query,
        ).toEqual(baselineWide);
        expect(
          wide.results.slice(5).map((r) => r.id),
          query,
        ).toEqual(['def0', 'def1']);
      }
    } finally {
      if (prevClaudeDir === undefined) delete process.env.CLAUDE_PROJECT_DIR;
      else process.env.CLAUDE_PROJECT_DIR = prevClaudeDir;
    }
  });
});
