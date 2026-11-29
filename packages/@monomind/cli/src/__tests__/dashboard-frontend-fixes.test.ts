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
