/**
 * dashboard.html front-end fixes: the live feed follows its session across a
 * background refresh, Claude Code /loop entries get no Stop button, a blocked
 * monoes.me popup is reported, the sidebar works from the keyboard, and icon
 * buttons and budget inputs have accessible names.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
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
    loadPageFunctions(
      dashboardScript,
      ['isClaudeCodeLoop', 'esc', 'fmtInterval', 'mmRenderLoops', 'renderLoops'],
      {
        ...stubs,
        apiFetch: async () => ({ loops }),
        ...globals,
      },
    );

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

describe('toggleMonoesConnection with a blocked popup', () => {
  afterEach(() => vi.useRealTimers());

  function load(popup: unknown) {
    vi.useFakeTimers();
    const showToast = vi.fn();
    const ctx = loadPageFunctions(dashboardScript, ['toggleMonoesConnection'], {
      setInterval,
      clearInterval,
      Date,
      document: { getElementById: () => ({ dataset: {} }) },
      fetch: async () => ({
        json: async () => ({ authorizeUrl: 'https://monoes.me/authorize?x=1' }),
      }),
      window: { open: () => popup },
      alert: vi.fn(),
      confirm: () => true,
      showToast,
      refreshMonoesStatus: vi.fn(async () => {}),
    });
    return { ctx, showToast };
  }

  it('leaves no timer running and tells the user the URL', async () => {
    const { ctx, showToast } = load(null);
    await ctx.toggleMonoesConnection();
    expect(vi.getTimerCount()).toBe(0);
    expect(showToast).toHaveBeenCalledTimes(1);
    expect(showToast.mock.calls[0][1]).toContain('https://monoes.me/authorize?x=1');
  });

  it('stops polling a popup that never closes after ten minutes', async () => {
    const { ctx } = load({ closed: false });
    await ctx.toggleMonoesConnection();
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000 + 2000);
    expect(vi.getTimerCount()).toBe(0);
    expect(ctx.refreshMonoesStatus).toHaveBeenCalled();
  });
});

describe('sidebar keyboard access', () => {
  it('every .nav-item[data-view] is a focusable button', () => {
    const items = [...HTML.matchAll(/<div class="nav-item[^"]*" data-view="[^"]+"[^>]*>/g)].map(
      (m) => m[0],
    );
    expect(items.length).toBeGreaterThan(10);
    for (const tag of items) {
      expect(tag).toContain('role="button"');
      expect(tag).toContain('tabindex="0"');
    }
    expect(HTML).toMatch(/<div class="nav-item active" data-view="now"[^>]*aria-current="page"/);
  });

  it('the Global header is focusable and exposes its expanded state', () => {
    const tag = /<div class="nav-glob-hdr"[^>]*>/.exec(HTML)?.[0] ?? '';
    expect(tag).toContain('role="button"');
    expect(tag).toContain('tabindex="0"');
    expect(tag).toContain('aria-expanded="false"');
    expect(tag).toContain('aria-controls="nav-glob-items"');
  });

  it('Enter and Space activate, other keys do not', () => {
    const ctx = loadPageFunctions(dashboardScript, ['activateOnEnterOrSpace']);
    for (const [key, clicks] of [
      ['Enter', 1],
      [' ', 1],
      ['a', 0],
    ] as const) {
      const click = vi.fn();
      const preventDefault = vi.fn();
      ctx.activateOnEnterOrSpace({ key, preventDefault, currentTarget: { click } });
      expect(click).toHaveBeenCalledTimes(clicks);
    }
  });
});

describe('accessible names', () => {
  it('budget modal inputs have labels', () => {
    for (const id of ['bm-daily', 'bm-monthly']) {
      expect(HTML).toContain(`id="${id}"`);
      expect(HTML).toMatch(new RegExp(`<label[^>]*for="${id}"`));
    }
  });

  it('every button whose text is only ✕ has an aria-label', () => {
    const buttons = [...HTML.matchAll(/<button((?:(?!<button)[^>])*)>\s*✕\s*<\/button>/g)];
    expect(buttons.length).toBeGreaterThan(10);
    for (const [tag, attrs] of buttons) expect(attrs, tag).toContain('aria-label=');
  });
});
