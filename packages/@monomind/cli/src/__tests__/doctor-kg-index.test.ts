/**
 * #909: the memory knowledge-graph index has a production caller — doctor
 * reports it, `doctor --fix` builds it once a graph passes the edge threshold,
 * and search then reads it.
 */

import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { doctorCommand } from '../commands/doctor.js';
import { checkMemoryKgIndex, fixMemoryKgIndex } from '../commands/doctor-kg-index-checks.js';
import { bridgeDeleteEntry, shutdownBridge } from '../memory/memory-bridge.js';
import { kgIndexStatus, kgIngest, kgSearch } from '../memory/memory-kg.js';
import { writeIndexStatus } from '../memory/memory-kg-index.js';
import { type KgScope, kgNamespaces, nodeKey } from '../memory/memory-kg-model.js';
import { orgKgScope, orgMemoryDbPath } from '../orgrt/org-memory.js';
import type { CommandContext } from '../types.js';

const ORIGINAL_CWD = process.cwd();
let root = '';

const edge = (source: string, target: string) => ({
  source,
  target,
  relation: 'depends_on',
  description: `${source} depends on ${target}`,
});

async function seed(options: { dbPath?: string; scope?: KgScope } = {}) {
  const names = ['Billing', 'Ledger', 'Invoices', 'Search', 'Crawler'];
  await kgIngest({
    nodes: names.map((name) => ({ name, type: 'service', description: `${name} service` })),
    edges: [edge('Billing', 'Ledger'), edge('Billing', 'Invoices'), edge('Search', 'Crawler')],
    originRef: 'seed',
    ...options,
  });
}

beforeAll(async () => {
  root = mkdtempSync(join(realpathSync(tmpdir()), 'mm-kg-index-'));
  mkdirSync(join(root, '.monomind', 'orgs'), { recursive: true });
  vi.stubEnv('MONOMIND_GLOBAL_BRAIN_DIR', join(root, 'global-brain'));
  vi.stubEnv('MONOMIND_NO_LOCAL_EMBEDDINGS', '1');
  vi.stubEnv('MONOMIND_CWD', root);
  process.chdir(root);
  await seed();
});

afterAll(async () => {
  await shutdownBridge();
  process.chdir(ORIGINAL_CWD);
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe('doctor: memory knowledge-graph index', () => {
  it('passes, and builds nothing, below the edge threshold', async () => {
    const check = await checkMemoryKgIndex({ cwd: root });
    expect(check).toMatchObject({ name: 'Memory KG Index', status: 'pass' });
    expect(check.message).toContain('3 edges');
    expect(await fixMemoryKgIndex({ cwd: root })).toBeNull();
    expect((await kgIndexStatus()).state).toBe('absent');
  });

  it('warns above the threshold while there is no index', async () => {
    const check = await checkMemoryKgIndex({ cwd: root, edgeThreshold: 3 });
    expect(check.status).toBe('warn');
    expect(check.message).toContain('index absent');
    expect(check.fix).toContain('monomind doctor -c kg-index --fix');
  });

  it('builds the index, which search then reads instead of scanning every edge', async () => {
    expect((await kgSearch({ query: 'Billing' })).scannedEdges).toBe(3);

    expect(await fixMemoryKgIndex({ cwd: root, edgeThreshold: 3 })).toBe(true);

    expect((await kgIndexStatus()).state).toBe('ready');
    expect((await checkMemoryKgIndex({ cwd: root, edgeThreshold: 3 })).status).toBe('pass');
    const indexed = await kgSearch({ query: 'Billing' });
    expect(indexed.triplets.map((t) => t.target).sort()).toEqual(['Invoices', 'Ledger']);
    expect(indexed.scannedEdges).toBe(2);
  });

  it('covers an org graph in the org store', async () => {
    const { writeFileSync } = await import('node:fs');
    writeFileSync(join(root, '.monomind', 'orgs', 'alpha.json'), '{"name":"alpha"}');
    const org = { dbPath: orgMemoryDbPath(root), scope: orgKgScope('alpha') };
    await seed(org);

    const check = await checkMemoryKgIndex({ cwd: root, edgeThreshold: 3 });
    expect(check.status).toBe('warn');
    expect(check.message).toContain('org:alpha');

    expect(await fixMemoryKgIndex({ cwd: root, edgeThreshold: 3 })).toBe(true);
    expect((await kgIndexStatus(org)).state).toBe('ready');
  });

  it('reports an edge whose endpoint is gone, and deletes nothing', async () => {
    await bridgeDeleteEntry({
      key: nodeKey('service', 'Crawler'),
      namespace: kgNamespaces().nodes,
    });
    const { kgIntegrityCheck } = await import('../memory/memory-kg.js');
    const dangling = (await kgIntegrityCheck()).dangling;

    const check = await checkMemoryKgIndex({ cwd: root, edgeThreshold: 3 });

    expect(dangling.length).toBeGreaterThan(0);
    expect(check.status).toBe('warn');
    expect(check.message).toContain('1 dangling edge');
    // A command that works: the rollback tool is not in the MCP tool list.
    expect(check.fix).toContain('monomind mcp exec -t memory_kg_rollback -p');
    expect(check.fix).not.toContain('org memory');
    expect(await fixMemoryKgIndex({ cwd: root, edgeThreshold: 3 })).toBeNull();
    expect((await kgIntegrityCheck()).edges).toBe(3);
  });

  it('names the org rollback command for a dangling edge of an org graph', async () => {
    const org = { dbPath: orgMemoryDbPath(root), scope: orgKgScope('alpha') };
    await bridgeDeleteEntry({
      key: nodeKey('service', 'Crawler'),
      namespace: kgNamespaces(org.scope).nodes,
      dbPath: org.dbPath,
    });

    const check = await checkMemoryKgIndex({ cwd: root, edgeThreshold: 3 });

    expect(check.fix).toContain('monomind org memory alpha rollback <originRef>');
  });

  it('is a doctor component whose --fix finishes an interrupted build', async () => {
    const org = { dbPath: orgMemoryDbPath(root), scope: orgKgScope('alpha') };
    const interrupted = { state: 'building' as const, schemaVersion: 1 };
    await writeIndexStatus(kgNamespaces(org.scope), interrupted, org.dbPath);
    const doctor = async (fix: boolean) => {
      const flags = { _: [], component: 'kg-index', fix };
      const ctx = { args: [], flags, cwd: root, interactive: false };
      const result = await doctorCommand.action!(ctx as unknown as CommandContext);
      return result!.data as { results: Array<{ name: string }>; fixes: unknown[] };
    };

    expect((await doctor(false)).results.map((r) => r.name)).toEqual(['Memory KG Index']);
    expect((await kgIndexStatus(org)).state).toBe('building');

    expect((await doctor(true)).fixes).toEqual([{ component: 'kg-index', outcome: 'applied' }]);
    expect((await kgIndexStatus(org)).state).toBe('ready');
  });
});
