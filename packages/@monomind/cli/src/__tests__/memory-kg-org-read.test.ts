// #904: a session can read an org's knowledge graph when it asks for it, by
// name, read-only; the default stays the project graph; and doctor reports the
// project and org graphs apart, warning when only the org side holds anything.
// Real stores in a temp project (a `.git` marker makes it the project root).

import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { checkMemoryKnowledgeGraph } from '../commands/doctor-memory-checks.js';
import { memoryKgSearch, memoryKgStats } from '../mcp-tools/memory-tools.js';
import { shutdownBridge } from '../memory/memory-bridge.js';
import { kgIngest, kgIngestRules, kgStats } from '../memory/memory-kg.js';
import { orgKgScope, orgMemoryDbPath } from '../orgrt/org-memory.js';

const roots: string[] = [];
let project: string;

beforeEach(() => {
  project = mkdtempSync(join(realpathSync(tmpdir()), 'kg-org-read-'));
  roots.push(project);
  mkdirSync(join(project, '.git'));
  mkdirSync(join(project, '.monomind', 'orgs'), { recursive: true });
  vi.stubEnv('MONOMIND_CWD', project);
});
afterEach(() => {
  vi.unstubAllEnvs();
});
afterAll(async () => {
  await shutdownBridge();
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

const call = async (tool: typeof memoryKgSearch, params: Record<string, unknown>) =>
  (await tool.handler(params)) as Record<string, any>;

/** What an org run's org_learn leaves: one entity and one rule in its scope. */
async function seedOrg(name: string): Promise<void> {
  writeFileSync(join(project, '.monomind', 'orgs', `${name}.json`), JSON.stringify({ name }));
  const scope = orgKgScope(name);
  const dbPath = orgMemoryDbPath(project);
  await kgIngest({
    nodes: [{ name: 'LaunchChecklist', description: 'the steps every launch follows' }],
    originRef: 'run:r1',
    scope,
    dbPath,
  });
  const rules = await kgIngestRules({
    rules: [{ rule: 'Always run the smoke test before a launch' }],
    originRef: 'run:r1',
    scope,
    dbPath,
  });
  expect(rules.accepted).toBe(1);
}

describe('memory_kg_search: org (#904)', () => {
  it('finds an org rule when asked, labelled with its org', async () => {
    await seedOrg('growth');
    const res = await call(memoryKgSearch, {
      query: 'smoke test before a launch',
      org: 'growth',
      nodeSet: 'rules',
    });
    expect(res.success).toBe(true);
    expect(res.org).toBe('growth');
    expect(res.context).toContain('smoke test');
  });

  it('reports role authorship on org entries written with an author in a real store', async () => {
    writeFileSync(join(project, '.monomind', 'orgs', 'ops.json'), JSON.stringify({ name: 'ops' }));
    const scope = orgKgScope('ops');
    const dbPath = orgMemoryDbPath(project);
    await kgIngest({
      nodes: [
        { name: 'DeployGate', description: 'DeployGate approves staging releases' },
        { name: 'StagingEnv', description: 'StagingEnv hosts pre-release checks' },
      ],
      edges: [
        {
          source: 'DeployGate',
          target: 'StagingEnv',
          relation: 'targets',
          description: 'DeployGate targets StagingEnv',
        },
      ],
      originRef: 'run:r2',
      scope,
      author: 'researcher',
      dbPath,
    });
    const res = await call(memoryKgSearch, { query: 'DeployGate StagingEnv', org: 'ops' });
    expect(res.success).toBe(true);
    expect(res.triplets[0]?.author).toBe('researcher');
    expect(res.seeds[0]?.author).toBe('researcher');
    expect(String(res.context)).toMatch(/^Written by role: researcher\n<knowledge-data id="/);
  });

  it('does not truncate authored org memory_kg_search context at 1024 characters in a real store', async () => {
    writeFileSync(join(project, '.monomind', 'orgs', 'ops.json'), JSON.stringify({ name: 'ops' }));
    const scope = orgKgScope('ops');
    const dbPath = orgMemoryDbPath(project);
    const pad = 'detail '.repeat(36);
    const edges = Array.from({ length: 7 }, (_, i) => ({
      source: 'Gateway0',
      target: `Target${i + 1}`,
      relation: 'connects_to',
      description: `Gateway0 connection ${i + 1} ${pad}END-${i + 1}`,
    }));
    const nodes = [
      { name: 'Gateway0', description: 'Gateway0 central router' },
      ...edges.map((e) => ({ name: e.target, description: `Target service ${e.target}` })),
    ];
    await kgIngest({ nodes, edges, originRef: 'run:r3', scope, author: 'researcher', dbPath });
    const res = await call(memoryKgSearch, { query: 'Gateway0', org: 'ops', limit: 8 });
    expect(res.success).toBe(true);
    const ctx = String(res.context);
    expect(ctx).toMatch(/^Written by role: researcher\n<knowledge-data id="/);
    for (let i = 1; i <= 7; i++) {
      expect(ctx).toContain(`END-${i}`);
    }
  });

  it('keeps the default on the project graph', async () => {
    await seedOrg('growth');
    const res = await call(memoryKgSearch, {
      query: 'smoke test before a launch',
      nodeSet: 'rules',
    });
    expect(res.success).toBe(true);
    expect(res.org).toBeUndefined();
    expect(res.context).not.toContain('smoke test');
  });

  it('refuses a name that is not an org name', async () => {
    for (const org of ['../../etc', 'a/b', '', '.hidden']) {
      const res = await call(memoryKgSearch, { query: 'x', org });
      expect(res.success, org).toBe(false);
      expect(res.error, org).toMatch(/org/i);
    }
  });

  it('refuses an org with no memory store, and never creates one', async () => {
    const res = await call(memoryKgSearch, { query: 'x', org: 'nobody' });
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/nobody/);
    expect(existsSync(orgMemoryDbPath(project))).toBe(false);
  });

  it('refuses an org this project does not have, beside one it has', async () => {
    await seedOrg('growth');
    const res = await call(memoryKgSearch, { query: 'launch', org: 'nobody' });
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/nobody/);
    // An org's artifact file and a differently cased name are not the org.
    writeFileSync(join(project, '.monomind', 'orgs', 'growth-state.json'), '{}');
    for (const org of ['growth-state', 'GROWTH'])
      expect((await call(memoryKgSearch, { query: 'launch', org })).success, org).toBe(false);
  });

  it('does not combine org with unverified session notes', async () => {
    await seedOrg('growth');
    const res = await call(memoryKgSearch, { query: 'x', org: 'growth', unverified: true });
    expect(res.success).toBe(false);
  });

  it('writes nothing to the org graph', async () => {
    await seedOrg('growth');
    const dbPath = orgMemoryDbPath(project);
    const before = await kgStats({ dbPath, scope: orgKgScope('growth') });
    await call(memoryKgSearch, { query: 'launch', org: 'growth' });
    await call(memoryKgStats, { org: 'growth', glossary: true });
    expect(await kgStats({ dbPath, scope: orgKgScope('growth') })).toEqual(before);
  });
});

describe('memory_kg_stats: org (#904)', () => {
  it("counts the org's own graph when asked, and the project's by default", async () => {
    await seedOrg('growth');
    const org = await call(memoryKgStats, { org: 'growth', glossary: true });
    expect(org).toMatchObject({ success: true, org: 'growth', rules: 1 });
    expect(org.nodes).toBeGreaterThanOrEqual(1);
    expect(org.glossary).toContain('LaunchChecklist');

    const shared = await call(memoryKgStats, {});
    expect(shared.org).toBeUndefined();
    expect(shared).toMatchObject({ success: true, nodes: 0, rules: 0 });
  });

  it('refuses a path-like org name', async () => {
    const res = await call(memoryKgStats, { org: '../x' });
    expect(res.success).toBe(false);
  });
});

describe('doctor: project and org graphs apart (#904)', () => {
  it('warns when the project graph is empty and an org graph is not', async () => {
    await seedOrg('growth');
    const check = await checkMemoryKnowledgeGraph();
    expect(check.status).toBe('warn');
    expect(check.message).toMatch(/project 0n\/0e\/0r/);
    expect(check.message).toMatch(/org growth \d+n\/0e\/1r/);
    expect(check.message).toMatch(/project graph is empty/i);
    expect(check.fix).toContain('memory_kg_search');
    expect(check.fix).toContain('promote');
  });

  it('passes once the project graph holds knowledge too', async () => {
    await seedOrg('growth');
    await kgIngest({ nodes: [{ name: 'BuildCache' }], originRef: 'session-1' });
    const check = await checkMemoryKnowledgeGraph();
    expect(check.status).toBe('pass');
    expect(check.message).toMatch(/org growth \d+n\/0e\/1r/);
  });
});
