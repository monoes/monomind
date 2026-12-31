/**
 * Org knowledge write authority and author capability labels:
 * - org_learn is offered to and accepted from only the coordinator role;
 * - kgPromote and org memory promote/rollback follow the same role check;
 * - org_remember remains available to every role;
 * - org_recall and org knowledge search show the writing role's capabilities
 *   beside the author outside the quoted-material block.
 */

import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

interface FakeEntry {
  id: string;
  key: string;
  namespace: string;
  content: string;
  tags: string[];
  metadata: Record<string, unknown>;
  hasEmbedding: boolean;
}

const store = new Map<string, Map<string, FakeEntry>>();
const byId = new Map<string, { namespace: string; key: string }>();
let idSeq = 0;

function ns(namespace: string): Map<string, FakeEntry> {
  let m = store.get(namespace);
  if (!m) store.set(namespace, (m = new Map()));
  return m;
}
function entriesIn(namespace: string): FakeEntry[] {
  return [...ns(namespace).values()];
}

vi.mock('../memory/memory-bridge.js', () => ({
  bridgeGetDbPath: (p: string) => p,
  getProjectRoot: () => ROOT,
  shutdownBridge: async () => {},
  bridgeStoreEntry: async (o: {
    key: string;
    value: string;
    namespace?: string;
    tags?: string[];
    metadata?: Record<string, unknown>;
    generateEmbeddingFlag?: boolean;
    ifVersion?: number | 'absent';
  }) => {
    const namespace = o.namespace ?? 'default';
    const existing = ns(namespace).get(o.key);
    if (o.ifVersion === 'absent' && existing) {
      return { success: false, id: existing.id, conflict: true, error: 'exists' };
    }
    const id = existing?.id ?? `entry_${++idSeq}`;
    ns(namespace).set(o.key, {
      id,
      key: o.key,
      namespace,
      content: o.value,
      tags: o.tags ?? [],
      metadata: o.metadata ?? {},
      hasEmbedding: o.generateEmbeddingFlag !== false,
    });
    byId.set(id, { namespace, key: o.key });
    return { success: true, id };
  },
  bridgeStoreByText: async (o: {
    keyPrefix: string;
    text: string;
    value: string;
    namespace?: string;
    tags?: string[];
    metadata?: Record<string, unknown>;
  }) => {
    const namespace = o.namespace ?? 'default';
    const key = `${o.keyPrefix}${++idSeq}`;
    const id = `entry_${idSeq}`;
    ns(namespace).set(key, {
      id,
      key,
      namespace,
      content: o.value,
      tags: o.tags ?? [],
      metadata: o.metadata ?? {},
      hasEmbedding: true,
    });
    byId.set(id, { namespace, key });
    return { success: true, id, key };
  },
  bridgeGetEntry: async (o: { key: string; namespace?: string }) => {
    const e = ns(o.namespace ?? 'default').get(o.key);
    return e ? { success: true, found: true, entry: e } : { success: true, found: false };
  },
  bridgeListEntries: async (o: { namespace?: string; limit?: number; offset?: number }) => {
    const entries = entriesIn(o.namespace ?? 'default').slice(
      o.offset ?? 0,
      (o.offset ?? 0) + Math.min(o.limit ?? 100, 10_000),
    );
    return { success: true, entries, total: entries.length };
  },
  bridgeDeleteEntry: async (o: { id?: string }) => {
    const loc = o.id ? byId.get(o.id) : undefined;
    if (!loc) return { success: true, deleted: false };
    ns(loc.namespace).delete(loc.key);
    byId.delete(o.id as string);
    return { success: true, deleted: true };
  },
  bridgeRecordUsage: async () => ({ success: true }),
  bridgeSearchEntries: async (o: { query: string; namespace?: string; limit?: number }) => {
    const tokens = o.query.toLowerCase().split(/\W+/).filter(Boolean);
    const hits = entriesIn(o.namespace ?? 'default')
      .filter((e) => tokens.some((t) => e.content.toLowerCase().includes(t)))
      .slice(0, o.limit ?? 10);
    return {
      success: true,
      searchTime: 0,
      searchMethod: 'keyword-fallback' as const,
      fallbackReason: 'no-embedding-model' as const,
      results: hits.map((h) => ({
        id: h.id,
        key: h.key,
        namespace: h.namespace,
        content: h.content,
        tags: h.tags,
        score: 0.9,
        rankScore: 0.9,
        provenance: 'keyword',
      })),
    };
  },
}));

import { memorySubcommand } from '../commands/org-memory-command.js';
import { memoryKgSearch } from '../mcp-tools/memory-kg-tools.js';
import { kgPromote } from '../memory/memory-kg.js';
import type { OrgDaemon } from '../orgrt/daemon.js';
import {
  learnOrgKnowledge,
  orgKgScope,
  orgMemoryDbPath,
  recallOrgMemory,
  rememberOrgMemory,
} from '../orgrt/org-memory.js';
import { describeRoleCapabilities } from '../orgrt/org-memory-format.js';
import { buildOrgTools } from '../orgrt/org-tools.js';
import { buildRoleSessionOpts } from '../orgrt/role-session-opts.js';
import { rolePromptFor } from '../orgrt/session-prompt.js';
import { type OrgDef, OrgDefSchema, type OrgRole } from '../orgrt/types.js';
import { stripAnsi } from '../output-table.js';

const ROOT = realpathSync(mkdtempSync(join(tmpdir(), 'mm-org-know-gov-')));
const DEF = {
  name: 'alpha',
  goal: 'maintain staging services',
  run_config: {},
  roles: [
    {
      id: 'boss',
      title: 'Coordinator',
      type: 'boss',
      reports_to: null,
      responsibilities: ['coordinate'],
      policy: { git: 'commit', denyTools: ['WebFetch'] },
    },
    {
      id: 'researcher',
      title: 'Researcher',
      type: 'researcher',
      reports_to: 'boss',
      responsibilities: ['research'],
      policy: { git: 'none', denyTools: ['Bash', 'Write', 'Edit'] },
    },
    {
      id: 'developer',
      title: 'Developer',
      type: 'specialist',
      reports_to: 'boss',
      responsibilities: ['implement'],
      policy: { git: 'push' },
    },
    {
      id: 'advisor',
      title: 'Advisor',
      type: 'specialist',
      reports_to: null,
      responsibilities: ['advise'],
      policy: { git: 'read', denyTools: ['Bash'] },
    },
  ],
} as unknown as OrgDef;

mkdirSync(join(ROOT, '.monomind', 'orgs'), { recursive: true });
mkdirSync(orgMemoryDbPath(ROOT), { recursive: true });
writeFileSync(join(ROOT, '.monomind', 'orgs', 'alpha.json'), JSON.stringify(DEF));

afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

function stubDaemon(running?: {
  bossRoleId: string;
  bus?: { emit: ReturnType<typeof vi.fn> };
}): OrgDaemon {
  const orgs = new Map();
  if (running) {
    orgs.set('alpha', {
      def: DEF,
      bus: running.bus ?? { emit: vi.fn(), otel: undefined },
      run: 'r1',
      bossRoleId: running.bossRoleId,
      agents: new Map(),
      glossary: [],
    });
  }
  return {
    root: ROOT,
    orgLearnedRuns: new Set<string>(),
    recallUsage: new Map<string, Set<string>>(),
    opts: {},
    orgs,
    learnOrgKnowledge: vi.fn(async () => 'ok'),
    rememberOrgMemory: vi.fn(async () => 'ok'),
    recallOrgMemory: vi.fn(async () => ({ text: '', hits: 0 })),
    searchProjectKnowledge: vi.fn(async () => ({ text: '', hits: 0 })),
    listGates: () => [],
  } as unknown as OrgDaemon;
}

function sessionOptsFor(daemon: OrgDaemon, role: OrgRole) {
  const running = {
    def: DEF,
    bus: { emit: vi.fn(), otel: undefined },
    run: 'r1',
    bossRoleId: 'boss',
    agents: new Map(),
    glossary: ['Gateway'],
  } as any;
  return buildRoleSessionOpts(
    daemon,
    'alpha',
    running,
    role,
    ROOT,
    { scrollback: [], taskProcesses: new Map(), lastMessageId: undefined } as any,
    new AbortController(),
    undefined,
    {} as any,
    {} as any,
    undefined,
  );
}

beforeEach(() => {
  store.clear();
  byId.clear();
  idSeq = 0;
  vi.unstubAllEnvs();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('coordinator-only durable org knowledge writes', () => {
  it('offers org_learn only to the coordinator role while keeping org_remember for every role', () => {
    const daemon = stubDaemon({ bossRoleId: 'boss' });
    const bossOpts = sessionOptsFor(daemon, DEF.roles[0] as OrgRole);
    const researcherOpts = sessionOptsFor(daemon, DEF.roles[1] as OrgRole);
    const developerOpts = sessionOptsFor(daemon, DEF.roles[2] as OrgRole);
    const advisorOpts = sessionOptsFor(daemon, DEF.roles[3] as OrgRole);

    const names = (o: ReturnType<typeof sessionOptsFor>) =>
      buildOrgTools(o as any).map((t) => t.name);

    expect(names(bossOpts)).toContain('org_learn');
    expect(names(bossOpts)).toContain('org_remember');

    for (const opts of [researcherOpts, developerOpts, advisorOpts]) {
      expect(names(opts)).not.toContain('org_learn');
      expect(names(opts)).toContain('org_remember');
    }

    // A non-coordinator role with reports_to: null is not instructed to call org_learn.
    expect(rolePromptFor(bossOpts as any)).toContain('org_learn');
    expect(rolePromptFor(advisorOpts as any)).not.toContain('org_learn');
  });

  it('accepts learnOrgKnowledge from the coordinator and refuses non-coordinator roles', async () => {
    const bus = { emit: vi.fn(), otel: undefined };
    const daemon = stubDaemon({ bossRoleId: 'boss', bus });

    const refused = await learnOrgKnowledge(
      daemon,
      'alpha',
      'r1',
      { nodes: [{ name: 'Gateway', description: 'Staging gateway' }] },
      'researcher',
    );
    expect(refused).toMatch(/coordinator/i);
    expect(daemon.orgLearnedRuns.has('alpha:r1')).toBe(false);
    expect(entriesIn('kg:nodes:org:alpha')).toHaveLength(0);

    const accepted = await learnOrgKnowledge(
      daemon,
      'alpha',
      'r1',
      { nodes: [{ name: 'Gateway', description: 'Staging gateway' }] },
      'boss',
    );
    expect(accepted).toMatch(/^Recorded in org knowledge graph/);
    expect(daemon.orgLearnedRuns.has('alpha:r1')).toBe(true);
    expect(entriesIn('kg:nodes:org:alpha').length).toBeGreaterThan(0);
  });

  it('restricts kgPromote and org memory promote/rollback to the coordinator or operator', async () => {
    const daemon = stubDaemon({ bossRoleId: 'boss' });
    await learnOrgKnowledge(
      daemon,
      'alpha',
      'r1',
      { nodes: [{ name: 'Gateway', description: 'Staging gateway' }] },
      'boss',
    );

    const deniedDirect = await kgPromote({
      originRef: 'run:r1',
      from: orgKgScope('alpha'),
      dbPath: orgMemoryDbPath(ROOT),
      orgRoot: ROOT,
      role: 'researcher',
    });
    expect(deniedDirect.success).toBe(false);
    expect(deniedDirect.error).toMatch(/coordinator/i);

    vi.stubEnv('MONOMIND_ORG_NAME', 'alpha');
    vi.stubEnv('MONOMIND_ORG_ROLE', 'researcher');
    const deniedEnv = await kgPromote({
      originRef: 'run:r1',
      from: orgKgScope('alpha'),
      dbPath: orgMemoryDbPath(ROOT),
      orgRoot: ROOT,
    });
    expect(deniedEnv.success).toBe(false);
    expect(deniedEnv.error).toMatch(/coordinator/i);

    const cliPromoteDenied = await memorySubcommand.action!({
      args: ['alpha', 'promote', 'run:r1'],
      flags: {},
      cwd: ROOT,
    } as any);
    expect(cliPromoteDenied?.success).toBe(false);

    const cliRollbackDenied = await memorySubcommand.action!({
      args: ['alpha', 'rollback', 'run:r1'],
      flags: {},
      cwd: ROOT,
    } as any);
    expect(cliRollbackDenied?.success).toBe(false);

    vi.stubEnv('MONOMIND_ORG_ROLE', 'boss');
    const allowedBoss = await kgPromote({
      originRef: 'run:r1',
      from: orgKgScope('alpha'),
      dbPath: orgMemoryDbPath(ROOT),
      orgRoot: ROOT,
    });
    expect(allowedBoss.success).toBe(true);
    expect(allowedBoss.nodes).toBe(1);
  });
});

describe('role capability labels beside memory authors', () => {
  it('shows role capabilities beside the author in org_recall, memory_kg_search, and org memory search', async () => {
    const daemon = stubDaemon({ bossRoleId: 'boss' });
    await rememberOrgMemory(
      ROOT,
      'alpha',
      DEF,
      'researcher',
      'Staging gateway port 8080.',
      'org',
      'r1',
    );
    await rememberOrgMemory(
      ROOT,
      'alpha',
      DEF,
      'developer',
      'Staging gateway uses TLS 1.3.',
      'org',
      'r1',
    );
    await learnOrgKnowledge(
      daemon,
      'alpha',
      'r1',
      {
        nodes: [{ name: 'Gateway', description: 'Staging gateway ingress' }],
        rules: [{ rule: 'Check staging Gateway health before deploy' }],
      },
      'boss',
    );

    const recalled = await recallOrgMemory(daemon, 'alpha', DEF, 'Staging gateway', 'boss');
    expect(recalled.text).toContain(
      'Written by role: researcher (git: none, no shell, no file writes)',
    );
    expect(recalled.text).toContain('Written by role: developer (git: push)');
    expect(recalled.text).toContain('Written by role: boss (coordinator, git: commit)');

    const mcpRes = (await memoryKgSearch.handler({
      query: 'Gateway',
      org: 'alpha',
    })) as Record<string, any>;
    expect(mcpRes.success).toBe(true);
    expect(String(mcpRes.context)).toContain('Written by role: boss (coordinator, git: commit)');

    const logged: string[] = [];
    const logSpy = vi
      .spyOn(console, 'log')
      .mockImplementation((m) => logged.push(stripAnsi(String(m))));
    try {
      await memorySubcommand.action!({
        args: ['alpha', 'search', 'Staging', 'gateway'],
        flags: {},
        cwd: ROOT,
      } as any);
    } finally {
      logSpy.mockRestore();
    }
    const text = logged.join('\n');
    expect(text).toContain('role: researcher');
    expect(text).toContain('git: none');
    expect(text).toContain('role: developer');
    expect(text).toContain('git: push');
    expect(text).toContain('Written by role: boss (coordinator, git: commit)');
  });

  it('labels roles with policy.access full as full access and git push', () => {
    const fullDef = OrgDefSchema.parse({
      name: 'full-org',
      goal: 'Ship releases',
      roles: [
        {
          id: 'boss',
          type: 'boss',
          reports_to: null,
          responsibilities: ['Coordinate'],
          policy: { access: 'full' },
        },
        {
          id: 'deployer',
          type: 'specialist',
          reports_to: 'boss',
          responsibilities: ['Deploy releases'],
          policy: { access: 'full', denyTools: ['Bash'], fileWrite: [] },
        },
      ],
    });
    expect(describeRoleCapabilities(fullDef, 'boss')).toBe('coordinator, access: full, git: push');
    expect(describeRoleCapabilities(fullDef, 'deployer')).toBe('access: full, git: push');
  });
});
