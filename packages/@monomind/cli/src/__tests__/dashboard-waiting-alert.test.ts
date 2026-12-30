/**
 * USE-16: Show a waiting human-input question on every dashboard view.
 * Verifies alerts rail item, document.title prefix, maybeNotify rising-edge
 * trigger, newestId sanitization, delegated click/dismiss handling, and nav placement.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { dashboardScript, loadPageFunctions, UI_DIR } from './dashboard-script.js';

const HTML = readFileSync(join(UI_DIR, 'dashboard.html'), 'utf-8');

interface MockEl {
  innerHTML: string;
  textContent: string;
  className: string;
  listeners: Record<string, Array<(e: any) => void>>;
  addEventListener: (ev: string, fn: (e: any) => void) => void;
  querySelectorAll: () => never[];
}

function makeEl(): MockEl {
  const el: MockEl = {
    innerHTML: '',
    textContent: '',
    className: '',
    listeners: {},
    addEventListener(ev, fn) {
      (el.listeners[ev] ??= []).push(fn);
    },
    querySelectorAll: () => [],
  };
  return el;
}

function setupHilHarness(hilResponses: Array<Record<string, unknown>>) {
  let hilCall = 0;
  const els: Record<string, MockEl> = {
    'alerts-rail': makeEl(),
    'bdg-humaninput': makeEl(),
    'hi-content': makeEl(),
    'hi-tab-count-pending': makeEl(),
    'hi-tab-count-answered': makeEl(),
    'hi-sub': makeEl(),
  };
  const doc = {
    title: 'monomind',
    getElementById: (id: string) => els[id] ?? null,
  };
  const switchView = vi.fn();
  const maybeNotify = vi.fn();
  const jumpToErrors = vi.fn();

  const ctx = loadPageFunctions(
    dashboardScript,
    [
      'esc',
      'baseName',
      '_hiIsPending',
      '_hiWhen',
      'renderHumanInputView',
      'renderHiCurrentTab',
      '_hiEntryHtml',
      '_hiPill',
      'updateHumanInputBadge',
      'updateAlerts',
      '_dismissAlert',
      '_onAlertRailClick',
    ],
    {
      DIR: '/proj',
      enc: encodeURIComponent,
      relTime: () => 'now',
      fmtCost: (v: number) => `$${v.toFixed(2)}`,
      _hiEntries: [],
      _hiTab: 'pending',
      _HI_KIND_LABEL: { question: 'Question', approval: 'Approval', gate: 'Decision gate' },
      dismissedAlerts: new Set<string>(),
      alertState: {
        todayCost: 0,
        todayCostIncomplete: false,
        monthCost: 0,
        monthCostIncomplete: false,
        errorCount: 0,
        longLoops: [],
        anomaly: null,
        budgetAlert: null,
        budgetCls: 'alert-warn',
        budgetId: 'budget-alert',
        waiting: { count: 0, blocking: 0, newestId: '' },
      },
      document: doc,
      switchView,
      maybeNotify,
      _jumpToErrors: jumpToErrors,
      apiFetch: async (url: string) => {
        if (url === '/api/projects') {
          return { projects: [{ path: '/proj', name: 'proj', hasOrgs: true }] };
        }
        if (url.startsWith('/api/hil?')) {
          const resp = hilResponses[Math.min(hilCall, hilResponses.length - 1)];
          hilCall++;
          return resp;
        }
        return {};
      },
    },
  );

  return { ctx, els, doc, switchView, maybeNotify, jumpToErrors };
}

describe('USE-16: waiting human input alert across all views', () => {
  it('shows a critical alert and (1) title for a blocking question, opens humaninput on click, and clears after answering', async () => {
    const { ctx, els, doc, switchView, maybeNotify } = setupHilHarness([
      {
        questions: [
          {
            questionId: 'q-block-1',
            org: 'alpha',
            role: 'ceo',
            question: 'Deploy to prod?',
            blocking: true,
            ts: 1000,
          },
        ],
      },
      // Second poll with same question still unanswered — should not re-notify
      {
        questions: [
          {
            questionId: 'q-block-1',
            org: 'alpha',
            role: 'ceo',
            question: 'Deploy to prod?',
            blocking: true,
            ts: 1000,
          },
        ],
      },
      // After answering
      {
        questions: [
          {
            questionId: 'q-block-1',
            org: 'alpha',
            role: 'ceo',
            question: 'Deploy to prod?',
            blocking: true,
            answer: 'Yes',
            answeredAt: 2000,
            ts: 1000,
          },
        ],
      },
    ]);

    await ctx.renderHumanInputView();

    const rail = els['alerts-rail'];
    expect(rail.className).toBe('has-alerts');
    expect(rail.innerHTML).toContain('alert-crit');
    expect(rail.innerHTML).toContain('data-alert-id="hil-1-q-block-1"');
    expect(rail.innerHTML).not.toContain('dismissAlert(');
    expect(doc.title.startsWith('(1)')).toBe(true);
    expect(doc.title).toBe('(1) monomind');
    expect(ctx.alertState.waiting).toEqual({ count: 1, blocking: 1, newestId: 'q-block-1' });
    expect(maybeNotify).toHaveBeenCalledTimes(1);

    // Click on the alert item opens humaninput
    const clickHandlers = rail.listeners.click ?? [];
    expect(clickHandlers.length).toBeGreaterThan(0);
    const alertEl = {
      dataset: { alertId: 'hil-1-q-block-1', alertAction: 'humaninput' },
      closest: (sel: string) => (sel.includes('alert-item') ? alertEl : null),
    };
    clickHandlers[0]({ target: alertEl, stopPropagation: vi.fn() });
    expect(switchView).toHaveBeenCalledWith('humaninput');

    // Second reload with same count does not call maybeNotify again
    await ctx.renderHumanInputView();
    expect(maybeNotify).toHaveBeenCalledTimes(1);

    // After answering, rail and title both clear
    await ctx.renderHumanInputView();
    expect(rail.className).toBe('');
    expect(rail.innerHTML).toBe('');
    expect(doc.title).toBe('monomind');
    expect(ctx.alertState.waiting.count).toBe(0);
    expect(maybeNotify).toHaveBeenCalledTimes(1);
  });

  it('uses alert-warn for non-blocking questions and sanitizes newestId', async () => {
    const { ctx, els, switchView } = setupHilHarness([
      {
        questions: [
          {
            questionId: `q'"><script>x</script>_9`,
            org: 'beta',
            role: 'dev',
            question: 'FYI',
            blocking: false,
            ts: 1000,
          },
        ],
      },
    ]);

    await ctx.renderHumanInputView();

    const rail = els['alerts-rail'];
    expect(rail.className).toBe('has-alerts');
    expect(rail.innerHTML).toContain('alert-warn');
    expect(rail.innerHTML).not.toContain('alert-crit');
    expect(ctx.alertState.waiting.newestId).toBe('qscriptxscript_9');
    expect(rail.innerHTML).toContain('data-alert-id="hil-1-qscriptxscript_9"');

    // Clicking the dismiss button (delegated) dismisses the alert without opening humaninput
    const stopPropagation = vi.fn();
    const alertEl = {
      dataset: { alertId: 'hil-1-qscriptxscript_9', alertAction: 'humaninput' },
      closest: (sel: string) => (sel === '[data-alert-id]' ? alertEl : null),
    };
    const dismissEl = {
      closest: (sel: string) => {
        if (sel === '.al-x') return dismissEl;
        if (sel === '[data-alert-id]') return alertEl;
        return null;
      },
    };
    rail.listeners.click[0]({ target: dismissEl, stopPropagation });
    expect(stopPropagation).toHaveBeenCalled();
    expect(switchView).not.toHaveBeenCalled();
    expect(rail.innerHTML).toBe('');
  });

  it('places humaninput nav item directly under Now, outside nav-glob-items, while keeping it in GLOBAL_VIEWS', () => {
    const nowIdx = HTML.indexOf('data-view="now"');
    const hiIdx = HTML.indexOf('data-view="humaninput"');
    const projIdx = HTML.indexOf('data-view="projects"');
    const globItemsIdx = HTML.indexOf('id="nav-glob-items"');

    expect(nowIdx).toBeGreaterThan(0);
    expect(hiIdx).toBeGreaterThan(nowIdx);
    expect(hiIdx).toBeLessThan(projIdx);
    expect(hiIdx).toBeLessThan(globItemsIdx);

    const globalViewsMatch = /const GLOBAL_VIEWS = \[([^\]]+)\];/.exec(HTML);
    expect(globalViewsMatch?.[1]).toContain("'humaninput'");

    expect(HTML).toMatch(/#alerts-rail\.has-alerts\s*\{\s*display:\s*flex;/);
  });

  it('keeps the (n) prefix in document.title when switching views', () => {
    const viewTitle = makeEl();
    const doc = {
      title: 'monomind',
      getElementById: (id: string) => (id === 'view-title' ? viewTitle : null),
      querySelectorAll: () => [],
    };
    const ctx = loadPageFunctions(dashboardScript, ['switchView'], {
      currentView: 'now',
      DIR: '/proj/demo',
      shortPath: (p: string) => p.split('/').pop() || p,
      GLOBAL_VIEWS: ['humaninput'],
      setGlobalNavOpen: vi.fn(),
      _pushHash: vi.fn(),
      renderProjects: vi.fn(),
      renderView: vi.fn(),
      viewRendered: { now: true, orgs: true },
      alertState: { waiting: { count: 2, blocking: 1, newestId: 'q2' } },
      document: doc,
    });
    ctx.switchView('orgs', { updateHash: false });
    expect(doc.title).toBe('(2) monomind · demo · Orgs');
    ctx.alertState.waiting.count = 0;
    ctx.switchView('now', { updateHash: false });
    expect(doc.title).toBe('monomind · demo · Now');
  });

  it('reloads /api/hil when org:question or resolution events arrive on the always-on stream while on Now', async () => {
    const scheduleReload = vi.fn();
    const ctx = loadPageFunctions(dashboardScript, ['_isHilSseEvent', '_v2HandleOrgSseEvent'], {
      DIR: '/proj/current',
      _v2SelOrg: null,
      _v2OrgData: null,
      _v2OrgTab: 'overview',
      _v2Orgs: [],
      _hiScheduleReload: scheduleReload,
      document: { querySelector: () => null, getElementById: () => null },
      CSS: { escape: (s: string) => s },
    });

    expect(HTML).toContain('_v2HandleOrgSseEvent(JSON.parse(e.data), seenKeys)');

    const seen = new Set<string>();
    // Question arrives while user stays on Now (no org selected)
    ctx._v2HandleOrgSseEvent(
      {
        type: 'org:question',
        org: 'alpha',
        from: 'ceo',
        questionId: 'q-live-1',
        question: 'Ship release?',
        ts: 1000,
        project: '/proj/current',
      },
      seen,
    );
    expect(scheduleReload).toHaveBeenCalledTimes(1);

    // Duplicate replay with same key is ignored
    ctx._v2HandleOrgSseEvent(
      {
        type: 'org:question',
        org: 'alpha',
        from: 'ceo',
        questionId: 'q-live-1',
        question: 'Ship release?',
        ts: 1000,
        project: '/proj/current',
      },
      seen,
    );
    expect(scheduleReload).toHaveBeenCalledTimes(1);

    // Question from a different project still triggers global Human Input reload
    ctx._v2HandleOrgSseEvent(
      {
        type: 'org:question',
        org: 'beta',
        from: 'dev',
        questionId: 'q-other-proj',
        question: 'Approve?',
        ts: 1001,
        project: '/proj/other',
      },
      seen,
    );
    expect(scheduleReload).toHaveBeenCalledTimes(2);

    // Resolution event also triggers reload so the alert clears automatically
    ctx._v2HandleOrgSseEvent(
      {
        type: 'org:question-answered',
        org: 'alpha',
        role: 'ceo',
        questionId: 'q-live-1',
        ts: 1002,
        project: '/proj/current',
      },
      seen,
    );
    expect(scheduleReload).toHaveBeenCalledTimes(3);

    // Non-HIL org event does not trigger reload
    ctx._v2HandleOrgSseEvent(
      {
        type: 'org:checkpoint',
        org: 'alpha',
        from: 'ceo',
        progress: 'working',
        ts: 1003,
        project: '/proj/current',
      },
      seen,
    );
    expect(scheduleReload).toHaveBeenCalledTimes(3);
  });

  it('shows only the waiting-question alert in the rail and keeps cost, error, anomaly, budget and loop alerts hidden', async () => {
    const { ctx, els } = setupHilHarness([
      { questions: [] },
      {
        questions: [
          {
            questionId: 'q-only',
            org: 'alpha',
            role: 'ceo',
            question: 'Confirm?',
            blocking: true,
            ts: 1000,
          },
        ],
      },
    ]);

    ctx.alertState.todayCost = 100;
    ctx.alertState.errorCount = 5;
    ctx.alertState.anomaly = 'Session unusually costly';
    ctx.alertState.budgetAlert = 'Budget exceeded';
    ctx.alertState.longLoops = ['loop-1'];

    // With no waiting questions, the rail stays hidden even when other alertState fields are populated
    await ctx.renderHumanInputView();
    const rail = els['alerts-rail'];
    expect(rail.className).toBe('');
    expect(rail.innerHTML).toBe('');

    // With a waiting question, ONLY the waiting-question alert renders in the rail
    await ctx.renderHumanInputView();
    expect(rail.className).toBe('has-alerts');
    expect(rail.innerHTML).toContain('data-alert-id="hil-1-q-only"');
    expect(rail.innerHTML).not.toContain('cost-crit');
    expect(rail.innerHTML).not.toContain('feed-errors');
    expect(rail.innerHTML).not.toContain('anomaly-sess');
    expect(rail.innerHTML).not.toContain('budget-alert');
    expect(rail.innerHTML).not.toContain('loop-loop-1');
  });
});
