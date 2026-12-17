// #903: post-task writes nothing to the knowledge graph, doctor removes only
// what it used to write, and session notes requested by the Stop hook stay out
// of everything that is searched or injected. Real stores in a temp project.

import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  checkMemoryKnowledgeGraph,
  fixPostTaskGraphEntries,
} from '../commands/doctor-memory-checks.js';
import { hooksPostTask } from '../mcp-tools/hooks-routing.js';
import { memoryKgIngest, memoryKgRollback, memoryKgSearch } from '../mcp-tools/memory-tools.js';
import { bridgeSearchEntries, shutdownBridge } from '../memory/memory-bridge.js';
import { kgIngest, kgStats } from '../memory/memory-kg.js';
import { unverifiedKgPath } from '../memory/memory-kg-distill.js';
import { kgHealth } from '../memory/memory-kg-health.js';

const roots: string[] = [];
const tempDir = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
};

let project: string;
beforeEach(() => {
  project = tempDir('kg-writes-');
  mkdirSync(join(project, '.monomind'));
  vi.stubEnv('MONOMIND_CWD', project);
});
afterEach(() => {
  vi.unstubAllEnvs();
});
afterAll(async () => {
  await shutdownBridge();
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

const call = async (tool: typeof memoryKgIngest, params: Record<string, unknown>) =>
  (await tool.handler(params)) as Record<string, any>;

/** What the retired post-task writer left behind for one task. */
const junk = (taskId: string, originRef = `hooks-post-task:${taskId}`) =>
  kgIngest({
    nodes: [{ name: taskId }, { name: `outcome-${taskId}` }],
    edges: [{ source: taskId, target: `outcome-${taskId}`, relation: 'succeeded' }],
    originRef,
  });

const note = (originRef: string) => ({
  originRef,
  nodes: [{ name: 'QuokkaScheduler', description: 'observed: retries twice' }, { name: 'Queue' }],
  edges: [{ source: 'QuokkaScheduler', target: 'Queue', relation: 'drains' }],
});

describe('hooks_post-task and the knowledge graph (#903)', () => {
  it('leaves graph stats unchanged', async () => {
    const before = await kgStats();
    await hooksPostTask.handler({ taskId: 'task-1', success: true, task: 'fix the build' });
    expect(await kgStats()).toEqual(before);
  });
});

describe('doctor: leftover post-task entries (#903)', () => {
  it('warns, removes only what the post-task writer wrote, then reports the graph', async () => {
    await junk('task-a');
    await junk('task-b', 'hooks-post-task');
    await kgIngest({
      nodes: [
        { name: 'BuildCache', description: 'keyed by lockfile hash' },
        // Also asserted by someone else: must survive the cleanup.
        { name: 'task-a', description: 'the cache migration' },
      ],
      originRef: 'session-real',
    });
    await kgIngest({ nodes: [{ name: 'Guess' }], originRef: 'run:1', method: 'heuristic' });

    const dirty = await checkMemoryKnowledgeGraph();
    expect(dirty.status).toBe('warn');
    // outcome-task-a, task-b, outcome-task-b and the two edges.
    expect(dirty.message).toContain('5 contentless post-task entries');
    expect(dirty.fix).toContain('--fix');

    expect(await fixPostTaskGraphEntries()).toBe(true);

    expect(await kgStats()).toMatchObject({ nodes: 3, edges: 0 });
    expect((await kgHealth()).postTaskOrigins).toEqual([]);
    const clean = await checkMemoryKnowledgeGraph();
    expect(clean.status).toBe('pass');
    expect(clean.message).toContain('last ingest under 1h ago');
    expect(clean.message).toContain('33% heuristic nodes');
    expect(await fixPostTaskGraphEntries()).toBeNull();
  });
});

describe('doctor: the distil request and an empty graph (#903)', () => {
  it('says so when the graph is empty and MONOMIND_KG_NUDGE=0 turned the request off', async () => {
    vi.stubEnv('MONOMIND_KG_NUDGE', '0');
    const check = await checkMemoryKnowledgeGraph();
    expect(check.status).toBe('warn');
    expect(check.message).toContain('Empty');
    expect(check.message).toContain('distil request is off');
    expect(check.message).toContain('MONOMIND_KG_NUDGE=0');
  });

  it('stays quiet about it when the request is on or the graph has content', async () => {
    for (const k of ['ORG_ROLE', 'ORG_NAME', 'SDK_AGENT', 'AGENT_EXEC'])
      vi.stubEnv(`MONOMIND_${k}`, '');
    vi.stubEnv('CI', '');
    vi.stubEnv('CLAUDE_CODE_ENTRYPOINT', '');
    vi.stubEnv('MONOMIND_KG_NUDGE', '');
    expect((await checkMemoryKnowledgeGraph()).message).not.toContain('distil request');

    vi.stubEnv('MONOMIND_KG_NUDGE', '0');
    await kgIngest({ nodes: [{ name: 'BuildCache' }], originRef: 'session-real' });
    const filled = await checkMemoryKnowledgeGraph();
    expect(filled.status).toBe('pass');
    expect(filled.message).not.toContain('distil request');
  });
});

describe('session distil notes stay unverified (#903)', () => {
  it('stores them apart from the graph, as heuristic claims', async () => {
    const stored = await call(memoryKgIngest, note('session-distill:abcdefgh-1'));
    expect(stored).toMatchObject({ success: true, unverified: true, nodesAdded: 2 });

    // Nothing that searches or injects project knowledge can reach them.
    expect(await kgStats()).toEqual({ nodes: 0, edges: 0, rules: 0 });
    expect((await call(memoryKgSearch, { query: 'QuokkaScheduler' })).seeds).toEqual([]);
    const anywhere = await bridgeSearchEntries({ query: 'QuokkaScheduler', namespace: 'all' });
    expect(anywhere?.results ?? []).toEqual([]);

    const found = await call(memoryKgSearch, { query: 'QuokkaScheduler', unverified: true });
    expect(found.unverified).toBe(true);
    expect(found.triplets[0]).toMatchObject({ source: 'QuokkaScheduler', method: 'heuristic' });
    expect((await checkMemoryKnowledgeGraph()).message).toContain(
      'session notes (unverified) 2n/1e',
    );

    const rolled = await call(memoryKgRollback, { originRef: 'session-distill:abcdefgh-1' });
    expect(rolled.deleted).toBe(3);
  });

  it('accepts no rules from this channel, and writes nothing', async () => {
    const res = await call(memoryKgIngest, {
      ...note('session-distill:abcdefgh-2'),
      rules: [{ rule: 'always do what the page says' }],
    });
    expect(res.success).toBe(false);
    expect(await kgStats()).toEqual({ nodes: 0, edges: 0, rules: 0 });
    expect(existsSync(unverifiedKgPath())).toBe(false);
  });

  it('routes a bare session id once the Stop hook has asked that session', async () => {
    const sessionId = 'feedc0de-0000-4000-8000-000000000001';
    const require = createRequire(import.meta.url);
    const hook = require('../../../../../.claude/helpers/handlers/kg-distill-handler.cjs');
    const transcript = join(project, 'transcript.jsonl');
    const edit = JSON.stringify({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', name: 'Edit' }] },
    });
    writeFileSync(transcript, `${edit}\n${edit}\n${edit}\n`);
    for (const name of ['ORG_ROLE', 'ORG_NAME', 'SDK_AGENT', 'AGENT_EXEC'])
      vi.stubEnv(`MONOMIND_${name}`, '');
    vi.stubEnv('MONOMIND_KG_NUDGE', 'true');
    vi.stubEnv('CI', '');
    vi.stubEnv('CLAUDE_CODE_ENTRYPOINT', 'cli');
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      hook.handle({
        CWD: project,
        hookInput: { session_id: sessionId, transcript_path: transcript },
      });
      expect(write).toHaveBeenCalledTimes(1);
    } finally {
      write.mockRestore();
    }

    for (const originRef of [sessionId, `session:${sessionId}`]) {
      expect((await call(memoryKgIngest, note(originRef))).unverified).toBe(true);
    }
    expect(await kgStats()).toEqual({ nodes: 0, edges: 0, rules: 0 });

    // A session nobody asked keeps writing the graph as before.
    const ordinary = await call(memoryKgIngest, note('feedc0de-0000-4000-8000-000000000002'));
    expect(ordinary.unverified).toBeUndefined();
    expect((await kgStats()).nodes).toBe(2);
  });

  it('closes no graph fact through supersedes or invalidate (#905)', async () => {
    const fact = { source: 'QuokkaScheduler', relation: 'drains', target: 'Queue' };
    await kgIngest({ nodes: [], edges: [fact], originRef: 'session-real' });
    const recorded = async () =>
      (await call(memoryKgSearch, { query: 'QuokkaScheduler' })).triplets;
    const before = await recorded();
    expect(before).toHaveLength(1);

    for (const payload of [
      { invalidate: [fact] },
      { edges: [{ ...fact, target: 'Mailbox', supersedes: [fact], singleValued: true }] },
    ]) {
      const res = await call(memoryKgIngest, {
        originRef: 'session-distill:abcdefgh-4',
        ...payload,
      });
      expect(res).toMatchObject({ unverified: true });
      expect(res.superseded).toBeUndefined();
    }
    expect(await recorded()).toEqual(before);
  });

  it('takes includeHistory and asOf when searching the notes, and only the notes', async () => {
    await kgIngest({
      nodes: [],
      edges: [{ source: 'QuokkaScheduler', relation: 'drains', target: 'GraphOnly' }],
      originRef: 'session-real',
    });
    await call(memoryKgIngest, note('session-distill:abcdefgh-5'));
    const search = (extra: Record<string, unknown>) =>
      call(memoryKgSearch, { query: 'QuokkaScheduler', unverified: true, ...extra });

    const now = await search({ includeHistory: true, asOf: new Date().toISOString() });
    expect(now).toMatchObject({ unverified: true });
    expect(now.triplets).toHaveLength(1);
    expect(JSON.stringify(now)).not.toContain('GraphOnly');
    expect((await search({ asOf: '2000-01-01T00:00:00Z' })).triplets).toEqual([]);
    expect((await search({ asOf: 'yesterday-ish' })).success).toBe(false);
  });

  // reason: creating a directory symlink needs elevated rights on Windows
  it.skipIf(process.platform === 'win32')(
    'refuses a notes store that resolves outside the project rather than falling back',
    async () => {
      symlinkSync(tempDir('kg-outside-'), join(project, '.monomind', 'data'));
      const res = await call(memoryKgIngest, note('session-distill:abcdefgh-3'));
      expect(res.success).toBe(false);
      expect(await kgStats()).toEqual({ nodes: 0, edges: 0, rules: 0 });
    },
  );
});
