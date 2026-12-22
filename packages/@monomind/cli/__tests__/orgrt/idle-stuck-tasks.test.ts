import { describe, expect, it } from 'vitest';
import {
  formatOpenTasksForNudge,
  formatOpenTasksForStop,
  openTasksOf,
} from '../../src/orgrt/idle-deadline.js';
import type { OrgTask } from '../../src/orgrt/task-dag-types.js';

const task = (over: Partial<OrgTask> & Pick<OrgTask, 'id' | 'status'>): OrgTask => ({
  title: `Task ${over.id}`,
  assignee: 'builder',
  deps: [],
  createdAt: 1_000_000,
  ...over,
});

describe('Finding 4: stuck task summaries for idle nudge and idle-stop', () => {
  it('openTasksOf filters to non-terminal tasks with id, title, status, assignee', () => {
    const tasks: OrgTask[] = [
      task({ id: 't1', status: 'done', assignee: 'builder', title: 'Build' }),
      task({ id: 't2', status: 'running', assignee: 'publisher', title: 'PUBLISH 2.33.0' }),
      task({ id: 't3', status: 'blocked', assignee: 'cli-qa', title: 'QA smoke' }),
      task({ id: 't4', status: 'ready', assignee: 'docs-writer', title: 'Update docs' }),
      task({ id: 't5', status: 'pending', assignee: 'auditor', title: 'Final audit' }),
      task({ id: 't6', status: 'failed', assignee: 'fixer', title: 'Old fix' }),
      task({ id: 't7', status: 'cancelled', assignee: 'fixer', title: 'Dropped' }),
    ];
    expect(openTasksOf(tasks)).toEqual([
      { id: 't2', title: 'PUBLISH 2.33.0', status: 'running', assignee: 'publisher' },
      { id: 't3', title: 'QA smoke', status: 'blocked', assignee: 'cli-qa' },
      { id: 't4', title: 'Update docs', status: 'ready', assignee: 'docs-writer' },
      { id: 't5', title: 'Final audit', status: 'pending', assignee: 'auditor' },
    ]);
  });

  it('formatOpenTasksForNudge lists id, status, assignee, title, and silent minutes', () => {
    const now = 1_000_000 + 25 * 60_000;
    const roleActivity = new Map<string, number>([['publisher', now - 18 * 60_000]]);
    const tasks: OrgTask[] = [
      task({
        id: 't2',
        status: 'running',
        assignee: 'publisher',
        title: 'PUBLISH 2.33.0',
        startedAt: 1_000_000,
      }),
      task({
        id: 't3',
        status: 'ready',
        assignee: 'docs-writer',
        title: 'Update docs',
        createdAt: now - 10 * 60_000,
      }),
    ];
    const out = formatOpenTasksForNudge(tasks, roleActivity, now);
    expect(out).toContain('Open tasks (2):');
    expect(out).toContain('t2 [running] (publisher, silent 18m): PUBLISH 2.33.0');
    expect(out).toContain('t3 [ready] (docs-writer, silent 10m): Update docs');
  });

  it('formatOpenTasksForNudge returns empty string when all tasks are terminal', () => {
    const tasks: OrgTask[] = [task({ id: 't1', status: 'done' })];
    expect(formatOpenTasksForNudge(tasks, new Map(), Date.now())).toBe('');
  });

  it('formatOpenTasksForStop renders first tasks inline and summarizes overflow', () => {
    const open = Array.from({ length: 7 }, (_, i) => ({
      id: `t${i + 1}`,
      title: `Work ${i + 1}`,
      status: 'running' as const,
      assignee: `role${i + 1}`,
    }));
    const out = formatOpenTasksForStop(open);
    expect(out).toContain('t1 [running] role1: Work 1');
    expect(out).toContain('t5 [running] role5: Work 5');
    expect(out).not.toContain('t6 [running]');
    expect(out).toContain('+2 more');
  });
});
