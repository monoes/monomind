/**
 * dashboard.html front-end fixes: the live feed follows its session across a
 * background refresh, Claude Code /loop entries get no Stop button, a blocked
 * monoes.me popup is reported, the sidebar works from the keyboard, and icon
 * buttons and budget inputs have accessible names.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { dashboardScript, loadPageFunctions, UI_DIR } from './dashboard-script.js';

const HTML = readFileSync(join(UI_DIR, 'dashboard.html'), 'utf-8');

describe('loadFeedSilent', () => {
  const A = { id: 'aaaa', file: 'a.jsonl' };
  const B = { id: 'bbbb', file: 'b.jsonl' };
  const N = { id: 'nnnn', file: 'n.jsonl' };

  function setup(liveTailMode: boolean) {
    const requested: string[] = [];
    const ctx = loadPageFunctions(dashboardScript, ['loadFeedSilent'], {
      DIR: '/proj',
      allSessions: [A, B],
      sessionIdx: 1,
      liveTailMode,
      enc: encodeURIComponent,
      renderFeedEvents: vi.fn(),
      loadFeedForSession: vi.fn(async () => {}),
      apiFetch: async (url: string) => {
        requested.push(url);
        return url.startsWith('/api/session-journal') ? { sessions: [N, A, B] } : { events: [] };
      },
    });
    return { ctx, requested };
  }

  it('keeps showing the same session when a new one appears at the front', async () => {
    const { ctx, requested } = setup(false);
    await ctx.loadFeedSilent();
    const sessionReq = requested.find((u) => u.startsWith('/api/session?'));
    expect(sessionReq).toContain(`file=${encodeURIComponent(B.file)}`);
    expect(ctx.sessionIdx).toBe(2);
    expect(ctx.loadFeedForSession).not.toHaveBeenCalled();
  });

  it('moves to the newest session (header included) when live tail is on', async () => {
    const { ctx } = setup(true);
    await ctx.loadFeedSilent();
    expect(ctx.sessionIdx).toBe(0);
    expect(ctx.loadFeedForSession).toHaveBeenCalledWith(N);
  });
});

describe('loop lists: Claude Code /loop entries', () => {
  const lockLoop = {
    id: '0b6e1f0e-session-id',
    sessionId: '0b6e1f0e-session-id',
    type: 'do',
    status: 'running',
    prompt: '(active session)',
    source: 'scheduled_tasks_lock',
  };
  const ownLoop = { ...lockLoop, id: 'loop-123-abcde', source: undefined };
  const stubs = {
    LOOP_STALE_MS: 2 * 60 * 60 * 1000,
    DIR: '/proj',
    enc: encodeURIComponent,
    relTime: () => 'now',
    fmtCountdown: () => '1m',
    buildLoopSparkline: () => '',
    startCountdowns: () => {},
    markLiveGlow: () => {},
  };
  const load = (loops: unknown[], globals = {}) =>
    loadPageFunctions(dashboardScript, ['isClaudeCodeLoop', 'esc', 'fmtInterval', 'mmRenderLoops', 'renderLoops'], {
      ...stubs,
      apiFetch: async () => ({ loops }),
      ...globals,
    });

  it('Mastermind Loops tab renders no stop handler for a lock-derived entry', async () => {
    const ctx = load([lockLoop]);
    const body = { innerHTML: '' };
    await ctx.mmRenderLoops(body);
    expect(body.innerHTML).not.toContain('stopLoop(');
    expect(body.innerHTML).toContain('Claude Code /loop');
  });

  it('Mastermind Loops tab still offers Stop for a dashboard loop', async () => {
    const ctx = load([ownLoop]);
    const body = { innerHTML: '' };
    await ctx.mmRenderLoops(body);
    expect(body.innerHTML).toContain('stopLoop(');
  });

  it('Sessions view loop list renders no stop handler for a lock-derived entry', async () => {
    const els: Record<string, { innerHTML: string; textContent: string }> = {};
    const document = {
      getElementById: (id: string) => (els[id] ??= { innerHTML: '', textContent: '' }),
    };
    const ctx = load([lockLoop], { document });
    await ctx.renderLoops();
    expect(els['loops-content'].innerHTML).toContain('loop-row');
    expect(els['loops-content'].innerHTML).not.toContain('stopLoop(');
  });
});
