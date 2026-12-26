// packages/@monomind/cli/src/__tests__/dashboard-org-worktrees.test.ts
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runtimeView } from '../ui/org-runtime.mjs';
import { dashboardScript, loadPageFunctions } from './dashboard-script.js';

const XSS = '<img src=x onerror=alert(1)>';
const dirs: string[] = [];

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('dashboard worktree preservation display on delete and stop', () => {
  it('_v2HandleDeleteOrg surfaces keptWorktrees and savedRefs escaped as text', async () => {
    const toasts: Array<{ title: string; msg: string; type: string }> = [];
    const noticeEl = { textContent: '', innerHTML: '', style: { display: 'none' } };
    const ctx = loadPageFunctions(
      dashboardScript,
      [
        '_v2HandleDeleteOrg',
        '_v2FormatWorktreeOutcome',
        '_v2RenderWorktreePreservation',
        '_v2ShowWorktreeNotice',
        'esc',
      ],
      {
        DIR: '',
        document: {
          getElementById: (id: string) => (id === 'org-worktree-notice' ? noticeEl : null),
        },
        fetch: async () => ({
          ok: true,
          json: async () => ({
            ok: true,
            keptWorktrees: [{ roleId: 'dev', path: `/tmp/${XSS}/worktree-dev`, reason: 'dirty' }],
            savedRefs: [{ roleId: 'qa', ref: `refs/monomind/orgs/demo/qa/${XSS}` }],
          }),
        }),
        showToast: (title: string, msg: string, type: string) => toasts.push({ title, msg, type }),
      },
    );

    await ctx._v2HandleDeleteOrg('demo');

    expect(toasts.length).toBe(1);
    expect(toasts[0].type).toBe('warn');
    expect(toasts[0].msg).toContain('worktree-dev');
    expect(toasts[0].msg).toContain('refs/monomind/orgs/demo/qa');
    expect(noticeEl.style.display).not.toBe('none');
    expect(noticeEl.innerHTML).not.toContain('<img');
    expect(noticeEl.innerHTML).toContain('&lt;img src=x');
    expect(noticeEl.innerHTML).toContain('worktree-dev');
    expect(noticeEl.innerHTML).toContain('refs/monomind/orgs/demo/qa');
  });

  it('_v2CheckStoppedWorktrees surfaces stopped keptWorktrees and savedRefs escaped as text', async () => {
    const toasts: Array<{ title: string; msg: string; type: string }> = [];
    const noticeEl = { textContent: '', innerHTML: '', style: { display: 'none' } };
    const ctx = loadPageFunctions(
      dashboardScript,
      [
        '_v2CheckStoppedWorktrees',
        '_v2FormatWorktreeOutcome',
        '_v2RenderWorktreePreservation',
        '_v2ShowWorktreeNotice',
        'esc',
      ],
      {
        DIR: '',
        document: {
          getElementById: (id: string) => (id === 'org-worktree-notice' ? noticeEl : null),
        },
        fetch: async () => ({
          ok: true,
          json: async () => ({
            worktreePreservation: {
              keptWorktrees: [{ roleId: 'dev', path: `/tmp/${XSS}/worktree-dev`, reason: 'dirty' }],
              savedRefs: [{ roleId: 'qa', ref: `refs/monomind/orgs/demo/qa/${XSS}` }],
            },
          }),
        }),
        showToast: (title: string, msg: string, type: string) => toasts.push({ title, msg, type }),
      },
    );

    await ctx._v2CheckStoppedWorktrees('demo');

    expect(toasts.length).toBe(1);
    expect(toasts[0].type).toBe('warn');
    expect(noticeEl.innerHTML).not.toContain('<img');
    expect(noticeEl.innerHTML).toContain('&lt;img src=x');
    expect(noticeEl.innerHTML).toContain('worktree-dev');
  });

  /** Run the post-stop check against a status that is 'running' for the first
   *  `busy` polls, on a clock that advances only while the page sleeps. */
  async function stopCheck(busy: number) {
    let now = 0;
    let polls = 0;
    const toasts: string[] = [];
    const ctx = loadPageFunctions(
      dashboardScript,
      [
        '_v2CheckStoppedWorktrees',
        '_v2FormatWorktreeOutcome',
        '_v2RenderWorktreePreservation',
        '_v2ShowWorktreeNotice',
        'esc',
      ],
      {
        DIR: '',
        Date: { now: () => now },
        setTimeout: (fn: () => void, ms: number) => {
          now += ms;
          fn();
        },
        document: { getElementById: () => ({ innerHTML: '', style: {} }) },
        fetch: async () => {
          const running = ++polls <= busy;
          return {
            ok: true,
            json: async () => ({
              live: false,
              status: running ? 'running' : 'stopped',
              worktreePreservation: {
                keptWorktrees: running ? [] : [{ roleId: 'dev', path: '/r/worktree-dev' }],
                savedRefs: running ? [{ roleId: 'dev', ref: 'refs/early' }] : [],
              },
            }),
          };
        },
        showToast: (_title: string, msg: string) => toasts.push(msg),
      },
    );
    await ctx._v2CheckStoppedWorktrees('demo');
    return { toasts, polls, waited: now };
  }

  it('waits for the org to be stopped before showing the notice once', async () => {
    const { toasts, polls } = await stopCheck(4);

    expect(polls).toBe(5);
    expect(toasts).toEqual([expect.stringContaining('/r/worktree-dev')]);
  });

  it('gives up after 30 s and shows what it has once', async () => {
    const { toasts, waited } = await stopCheck(1000);

    expect(waited).toBe(30_000);
    expect(toasts).toEqual([expect.stringContaining('refs/early')]);
  });

  it('runtimeView includes worktree-kept and worktree-ref-saved events and dashboard escapes them', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dash-wt-stop-'));
    dirs.push(root);
    const orgDir = join(root, '.monomind', 'orgs');
    const runDir = join(orgDir, 'demo', 'run-1');
    mkdirSync(runDir, { recursive: true });
    writeFileSync(
      join(orgDir, 'demo.json'),
      JSON.stringify({
        name: 'demo',
        goal: 'test',
        roles: [{ id: 'boss', title: 'Boss', type: 'boss', reports_to: null }],
      }),
    );
    writeFileSync(
      join(orgDir, 'demo', 'runtime.json'),
      JSON.stringify({ status: 'stopped', run: 'run-1', closedBy: 'manual' }),
    );
    writeFileSync(
      join(runDir, 'bus.jsonl'),
      `${[
        JSON.stringify({
          ts: Date.now(),
          type: 'audit',
          from: 'dev',
          reason: 'worktree-kept',
          msg: `kept worktree at /tmp/${XSS}/worktree-dev`,
          data: { roleId: 'dev', path: `/tmp/${XSS}/worktree-dev`, reason: 'dirty' },
        }),
        JSON.stringify({
          ts: Date.now(),
          type: 'audit',
          from: 'qa',
          reason: 'worktree-ref-saved',
          msg: `saved ref refs/monomind/orgs/demo/qa/${XSS}`,
          data: { roleId: 'qa', savedRef: `refs/monomind/orgs/demo/qa/${XSS}` },
        }),
      ].join('\n')}\n`,
    );

    const view = await runtimeView(root, 'demo');
    expect(view?.audit.some((a: any) => a.reason === 'worktree-kept')).toBe(true);
    expect(view?.audit.some((a: any) => a.reason === 'worktree-ref-saved')).toBe(true);
    expect(view?.worktreePreservation?.keptWorktrees?.length).toBe(1);
    expect(view?.worktreePreservation?.savedRefs?.length).toBe(1);

    const ctx = loadPageFunctions(dashboardScript, ['_v2RenderWorktreePreservation', 'esc'], {});
    const html = ctx._v2RenderWorktreePreservation(view?.worktreePreservation);
    expect(html).toContain('worktree-dev');
    expect(html).toContain('refs/monomind/orgs/demo/qa');
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;img src=x');
  });
});
