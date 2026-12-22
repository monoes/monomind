/**
 * Tests for `monomind_query_script` opt-in gating and read-only helpers
 * over Monograph, Second Brain, and Memory KG (Opportunity 7).
 *
 * Sandbox escape / timeout / output-cap tests live in query-script-sandbox.test.ts.
 */

import { mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeDb, openDb } from '@monoes/monograph';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  isQueryScriptEnabled,
  monomindQueryScriptTool,
  runQueryScript,
} from '../mcp-tools/query-script-tools.js';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3') as typeof import('better-sqlite3');

interface Fixture {
  root: string;
  monographDb: string;
  memoryDb: string;
  globalBrainDb: string;
}

function createFixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), 'mm-query-script-'));
  const monographDb = join(root, '.monomind', 'monograph.db');
  const memoryDb = join(root, 'store', 'memory.db');
  const globalBrainDb = join(root, 'global-brain', 'memory.db');
  mkdirSync(join(root, '.monomind'), { recursive: true });
  mkdirSync(join(root, 'store'), { recursive: true });
  mkdirSync(join(root, 'global-brain'), { recursive: true });

  const mg = openDb(monographDb);
  try {
    const insertNode = mg.prepare(
      `INSERT INTO nodes (id, label, name, norm_label, file_path, start_line, end_line, is_exported, language)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'typescript')`,
    );
    const insertEdge = mg.prepare(
      `INSERT INTO edges (id, source_id, target_id, relation, confidence, confidence_score, weight)
       VALUES (?, ?, ?, ?, 'EXTRACTED', 1.0, 1.0)`,
    );

    insertNode.run(
      'fn:chargeInvoice',
      'Function',
      'chargeInvoice',
      'chargeinvoice',
      'src/billing/invoice.ts',
      10,
      35,
      1,
    );
    insertNode.run(
      'fn:validateCard',
      'Function',
      'validateCard',
      'validatecard',
      'src/billing/card.ts',
      5,
      20,
      1,
    );
    insertNode.run(
      'fn:runCheckout',
      'Function',
      'runCheckout',
      'runcheckout',
      'src/routes/checkout.ts',
      15,
      50,
      1,
    );
    insertNode.run(
      'fn:retryBilling',
      'Function',
      'retryBilling',
      'retrybilling',
      'src/jobs/retry.ts',
      1,
      25,
      1,
    );
    insertNode.run(
      'file:invoice.test',
      'File',
      'invoice.test.ts',
      'invoice.test.ts',
      'tests/invoice.test.ts',
      1,
      40,
      0,
    );
    insertNode.run(
      'file:invoice',
      'File',
      'invoice.ts',
      'invoice.ts',
      'src/billing/invoice.ts',
      1,
      50,
      0,
    );

    for (let i = 0; i < 65; i++) {
      insertNode.run(
        `fn:bulkHelper_${i}`,
        'Function',
        `bulkHelper_${i}`,
        `bulkhelper_${i}`,
        `src/bulk/h${i}.ts`,
        1,
        10,
        1,
      );
    }

    insertEdge.run('e:1', 'fn:runCheckout', 'fn:chargeInvoice', 'CALLS');
    insertEdge.run('e:2', 'fn:retryBilling', 'fn:runCheckout', 'CALLS');
    insertEdge.run('e:3', 'fn:chargeInvoice', 'fn:validateCard', 'CALLS');
    insertEdge.run('e:4', 'file:invoice.test', 'fn:chargeInvoice', 'TESTS');
    insertEdge.run('e:5', 'file:invoice.test', 'file:invoice', 'IMPORTS');
    mg.prepare("INSERT OR REPLACE INTO index_meta (key, value) VALUES ('indexed_at', ?)").run(
      new Date().toISOString(),
    );
  } finally {
    closeDb(mg);
  }

  const initMemDb = (dbPath: string, entries: Array<Record<string, unknown>>) => {
    const db = new Database(dbPath);
    try {
      db.exec(`
        CREATE TABLE memory_entries (
          id TEXT PRIMARY KEY,
          key TEXT NOT NULL,
          content TEXT NOT NULL,
          type TEXT NOT NULL,
          namespace TEXT NOT NULL,
          tags TEXT NOT NULL,
          metadata TEXT NOT NULL,
          owner_id TEXT,
          access_level TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          expires_at INTEGER,
          event_at INTEGER,
          version INTEGER NOT NULL DEFAULT 1,
          "references" TEXT NOT NULL,
          access_count INTEGER NOT NULL DEFAULT 0,
          last_accessed_at INTEGER NOT NULL
        );
        CREATE VIRTUAL TABLE memory_entries_fts USING fts5(
          entry_id UNINDEXED,
          key,
          content,
          tokenize='porter unicode61'
        );
      `);
      const ins = db.prepare(
        `INSERT INTO memory_entries
         (id, key, content, type, namespace, tags, metadata, owner_id, access_level,
          created_at, updated_at, expires_at, event_at, version, "references", access_count, last_accessed_at)
         VALUES (?, ?, ?, 'semantic', ?, ?, ?, NULL, 'project', ?, ?, ?, NULL, 1, '[]', 0, ?)`,
      );
      const insFts = db.prepare(
        'INSERT INTO memory_entries_fts (entry_id, key, content) VALUES (?, ?, ?)',
      );
      const now = Date.now();
      for (const e of entries) {
        ins.run(
          e.id,
          e.key,
          e.content,
          e.namespace,
          JSON.stringify(e.tags ?? []),
          JSON.stringify(e.metadata ?? {}),
          now,
          now,
          e.expires_at ?? null,
          now,
        );
        insFts.run(e.id, e.key, e.content);
      }
    } finally {
      db.close();
    }
  };

  initMemDb(memoryDb, [
    {
      id: 'doc-1',
      key: 'doc:abc123:0',
      content: 'Billing architecture requires idempotency keys on every chargeInvoice retry.',
      namespace: 'knowledge:shared',
      tags: ['src:docs/billing-adr.md'],
      metadata: {},
    },
    {
      id: 'kg-node-1',
      key: 'n:chargeinvoice',
      content: 'chargeInvoice — Core payment capture function for customer invoices',
      namespace: 'kg:nodes',
      tags: ['kg', 'function'],
      metadata: { kg: 'node', name: 'chargeInvoice', type: 'function' },
    },
    {
      id: 'kg-node-2',
      key: 'n:stripe_gateway',
      content: 'StripeGateway — External payment provider used by billing',
      namespace: 'kg:nodes',
      tags: ['kg', 'service'],
      metadata: { kg: 'node', name: 'StripeGateway', type: 'service' },
    },
    {
      id: 'kg-edge-live',
      key: 'e:live1',
      content: 'chargeInvoice sends payment requests to StripeGateway with idempotency tokens',
      namespace: 'kg:edges',
      tags: ['kg', 'edge'],
      metadata: {
        kg: 'edge',
        src: 'n:chargeinvoice',
        dst: 'n:stripe_gateway',
        source_name: 'chargeInvoice',
        target_name: 'StripeGateway',
        relation: 'calls_provider',
        method: 'asserted',
      },
    },
    {
      id: 'kg-edge-closed',
      key: 'e:closed1',
      content: 'chargeInvoice used legacy PayPal v1 API',
      namespace: 'kg:edges',
      tags: ['kg', 'edge'],
      metadata: {
        kg: 'edge',
        src: 'n:chargeinvoice',
        dst: 'n:legacy_paypal',
        source_name: 'chargeInvoice',
        target_name: 'LegacyPayPal',
        relation: 'used_provider',
        valid_to: Date.now() - 10_000,
      },
    },
  ]);

  initMemDb(globalBrainDb, [
    {
      id: 'gdoc-1',
      key: 'doc:glob99:0',
      content: 'Global runbook: payment idempotency keys must be UUIDv4.',
      namespace: 'knowledge:global',
      tags: ['src:/kb/payments.md'],
      metadata: {},
    },
  ]);

  return { root, monographDb, memoryDb, globalBrainDb };
}

describe('monomind_query_script opt-in gating', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('is disabled by default and enabled via env or toolset flag', () => {
    expect(isQueryScriptEnabled({})).toBe(false);
    expect(isQueryScriptEnabled({ MONOMIND_MCP_QUERY_SCRIPT: '0' })).toBe(false);
    expect(isQueryScriptEnabled({ MONOMIND_MCP_QUERY_SCRIPT: '1' })).toBe(true);
    expect(isQueryScriptEnabled({ MONOMIND_MCP_QUERY_SCRIPT: 'true' })).toBe(true);
    expect(isQueryScriptEnabled({ MONOMIND_MCP_TOOLSETS: 'core,query-script' })).toBe(true);
    expect(isQueryScriptEnabled({ MONOMIND_MCP_TOOLSETS: 'codemode' })).toBe(true);
    expect(isQueryScriptEnabled({ MONOMIND_MCP_TOOLSETS: 'core,graph' })).toBe(false);
  });

  it('is NOT advertised by default and fails closed when invoked without opt-in', async () => {
    vi.stubEnv('MONOMIND_MCP_QUERY_SCRIPT', '');
    vi.stubEnv('MONOMIND_MCP_TOOLSETS', '');
    vi.stubEnv('MONOMIND_MCP_FULL', '');
    vi.resetModules();
    const { listMCPTools } = await import('../mcp-client.js');
    const names = (await listMCPTools()).map((t) => t.name);
    expect(names).not.toContain('monomind_query_script');

    // Direct handler invocation must still fail closed (obscurity is not the gate).
    const res = (await monomindQueryScriptTool.handler({ code: 'return 1 + 1;' })) as {
      isError?: boolean;
      content: Array<{ text?: string }>;
    };
    expect(res.isError).toBe(true);
    expect(res.content[0]?.text).toMatch(/disabled|MONOMIND_MCP_QUERY_SCRIPT/i);
  });

  it('is advertised when MONOMIND_MCP_QUERY_SCRIPT=1 or MONOMIND_MCP_TOOLSETS=query-script', async () => {
    vi.stubEnv('MONOMIND_MCP_QUERY_SCRIPT', '1');
    vi.stubEnv('MONOMIND_MCP_FULL', '');
    vi.resetModules();
    const { listMCPTools } = await import('../mcp-client.js');
    const names = (await listMCPTools()).map((t) => t.name);
    expect(names).toContain('monomind_query_script');

    vi.stubEnv('MONOMIND_MCP_QUERY_SCRIPT', '');
    vi.stubEnv('MONOMIND_MCP_TOOLSETS', 'query-script');
    vi.resetModules();
    const { listMCPTools: list2 } = await import('../mcp-client.js');
    expect((await list2()).map((t) => t.name)).toContain('monomind_query_script');
  });

  it('is not registered at all when not opted in, even for the full profile', async () => {
    vi.stubEnv('MONOMIND_MCP_QUERY_SCRIPT', '');
    vi.stubEnv('MONOMIND_MCP_TOOLSETS', '');
    vi.resetModules();
    const { monomindTools } = await import('../mcp-tools/monomind-tools.js');
    expect(monomindTools.map((t) => t.name)).not.toContain('monomind_query_script');
  });

  it.each(['query-script', 'codemode', 'graph,query-script'])(
    'MONOMIND_MCP_TOOLSETS=%s exposes the tool to the server toolset filter',
    async (value) => {
      vi.stubEnv('MONOMIND_MCP_TOOLSETS', value);
      vi.resetModules();
      const sets = await import('../mcp-toolsets.js');
      const toolsets = sets.resolveEnvToolsets() ?? [];
      expect(sets.parseToolsets(toolsets).unknown).toEqual([]);
      expect(sets.isToolInToolsets('monomind_query_script', toolsets)).toBe(true);
      expect(sets.isToolInToolsets('monomind_tool_search', toolsets)).toBe(false);
      const listed = await sets.listToolsForToolsets(toolsets);
      const tool = listed.find((t) => t.name === 'monomind_query_script');
      expect(tool?.annotations?.readOnlyHint).toBe(true);
    },
  );
});

describe('monomind_query_script helpers & read-only guarantees', () => {
  let fx: Fixture;

  beforeAll(() => {
    fx = createFixture();
  });

  afterAll(() => {
    rmSync(fx.root, { recursive: true, force: true });
  });

  it('composes Monograph search, callers, callees, tests, and impact in one script', async () => {
    const res = await runQueryScript(
      `
      const hits = monograph.search('chargeInvoice');
      const target = hits[0];
      const callers = monograph.callers(target.id);
      const callees = monograph.callees(target.id);
      const tests = monograph.tests(target.id);
      const impact = monograph.impact(target.id, { depth: 3 });
      return {
        target: target.name,
        callers: callers.map((c) => c.name),
        callees: callees.map((c) => c.name),
        tests: tests.map((t) => t.filePath),
        affectedFiles: impact.affectedFiles,
        riskLevel: impact.riskLevel,
      };
      `,
      {
        monographDbPath: fx.monographDb,
        memoryDbPath: fx.memoryDb,
        globalBrainDbPath: fx.globalBrainDb,
      },
    );

    expect(res.ok, res.error).toBe(true);
    const data = res.data as Record<string, any>;
    expect(data.target).toBe('chargeInvoice');
    expect(data.callers).toContain('runCheckout');
    expect(data.callees).toContain('validateCard');
    expect(data.tests).toContain('tests/invoice.test.ts');
    expect(data.affectedFiles).toContain('src/routes/checkout.ts');
    expect(data.affectedFiles).toContain('src/jobs/retry.ts');
    expect(typeof data.riskLevel).toBe('string');
  });

  it('queries Second Brain docs and Memory KG (filtering closed facts by default)', async () => {
    const res = await runQueryScript(
      `
      const docs = secondBrain.searchDocs('idempotency', { store: 'all' });
      const kgCurrent = kg.search('chargeInvoice');
      const kgAll = searchKg('chargeInvoice', { includeHistory: true });
      return {
        docCount: docs.length,
        scopes: docs.map((d) => d.scope).sort(),
        liveRelations: kgCurrent.triplets.map((t) => t.relation),
        allRelations: kgAll.triplets.map((t) => t.relation).sort(),
        seeds: kgCurrent.seeds.map((s) => s.name),
      };
      `,
      {
        monographDbPath: fx.monographDb,
        memoryDbPath: fx.memoryDb,
        globalBrainDbPath: fx.globalBrainDb,
      },
    );

    expect(res.ok, res.error).toBe(true);
    const data = res.data as Record<string, any>;
    expect(data.docCount).toBe(2);
    expect(data.scopes).toEqual(['global', 'shared']);
    expect(data.liveRelations).toEqual(['calls_provider']);
    expect(data.allRelations).toEqual(['calls_provider', 'used_provider']);
    expect(data.seeds).toContain('chargeInvoice');
  });

  it('enforces row caps and does not modify SQLite files', async () => {
    const mtimeBefore = statSync(fx.monographDb).mtimeMs;
    const res = await runQueryScript(
      `
      const hits = monograph.search('bulkHelper', { limit: 9999 });
      return { count: hits.length };
      `,
      {
        monographDbPath: fx.monographDb,
        memoryDbPath: fx.memoryDb,
      },
    );
    expect(res.ok, res.error).toBe(true);
    expect((res.data as { count: number }).count).toBeLessThanOrEqual(50);
    expect(statSync(fx.monographDb).mtimeMs).toBe(mtimeBefore);
  });
});
