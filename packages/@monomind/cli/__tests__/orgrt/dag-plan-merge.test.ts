// packages/@monomind/cli/__tests__/orgrt/dag-plan-merge.test.ts
// Verifies dagPlanGraph validates atomically (cyclic plan adds nothing) and
// TaskDag.merge demotes a ready target back to pending when unmet deps are added.

import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from '../../src/__tests__/tmp-track.js';
import { OrgDaemon } from '../../src/orgrt/daemon.js';
import { dagPlanGraph } from '../../src/orgrt/decisions.js';
import { TaskDag } from '../../src/orgrt/task-dag.js';
import { OrgDefSchema } from '../../src/orgrt/types.js';

describe('TaskDag.merge ready->pending invariant', () => {
  it('sets a ready target back to pending when merging adds an unmet dependency', () => {
    const dag = new TaskDag();
    const prereq = dag.add('Prerequisite', 'worker');
    const source = dag.add('Source task', 'worker', [prereq.id]);
    const target = dag.add('Target task', 'worker');

    expect(prereq.status).toBe('ready');
    expect(source.status).toBe('pending');
    expect(target.status).toBe('ready');

    const merged = dag.merge(source.id, target.id);
    expect(merged.deps).toContain(prereq.id);
    expect(merged.status).toBe('pending');
    expect(dag.ready().map((t) => t.id)).toEqual([prereq.id]);

    // Completing the prerequisite promotes the merged target back to ready
    const promoted = dag.complete(prereq.id, 'done');
    expect(promoted.map((t) => t.id)).toContain(target.id);
    expect(dag.get(target.id)?.status).toBe('ready');
  });
});

describe('dagPlanGraph atomicity', () => {
  let root: string;
  let daemon: OrgDaemon | undefined;

  beforeEach(() => {
    vi.stubEnv('MONOMIND_MODEL_REFRESH', '0');
    root = mkdtempSync(join(tmpdir(), 'orgrt-dag-plan-'));
    mkdirSync(join(root, '.monomind', 'orgs'), { recursive: true });
    const def = OrgDefSchema.parse({
      name: 'planorg',
      goal: 'plan atomicity',
      roles: [
        { id: 'boss', type: 'boss' },
        { id: 'worker', type: 'worker', reports_to: 'boss' },
      ],
      run_config: { idle_minutes: 0 },
    });
    writeFileSync(join(root, '.monomind', 'orgs', 'planorg.json'), JSON.stringify(def));
  });

  afterEach(async () => {
    await daemon?.stopAll().catch(() => {});
    daemon = undefined;
    vi.unstubAllEnvs();
  });

  it('adds nothing to the DAG when a plan contains a dependency cycle', async () => {
    daemon = new OrgDaemon(root, {
      forward: false,
      crossProcess: false,
      stopWaitMs: 100,
      queryFn: (async function* ({ prompt }: any) {
        if (prompt && typeof prompt[Symbol.asyncIterator] === 'function') {
          for await (const _m of prompt) {
            yield { type: 'result', session_id: 's1', subtype: 'success' };
          }
        }
      }) as any,
    });

    const running = await daemon.startOrg('planorg');
    const raw = dagPlanGraph(daemon, 'planorg', 'boss', [
      { name: 'a', title: 'Valid first task', assignee: 'worker' },
      { name: 'b', title: 'Cycle part 1', assignee: 'worker', after: ['c'] },
      { name: 'c', title: 'Cycle part 2', assignee: 'worker', after: ['b'] },
    ]);
    const parsed = JSON.parse(raw);
    expect(parsed.error).toMatch(/unresolved dependencies/);
    expect(running.taskDag!.all()).toEqual([]);
    await daemon.stopOrg('planorg');
  });
});
