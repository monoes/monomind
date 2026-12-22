/**
 * Tests for route-handler.cjs and edit-handler.cjs
 */

import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

const _savedHookQuiet = process.env.MONOMIND_HOOK_QUIET;
beforeEach(() => {
  delete process.env.MONOMIND_HOOK_QUIET;
});
afterEach(() => {
  if (_savedHookQuiet !== undefined) process.env.MONOMIND_HOOK_QUIET = _savedHookQuiet;
  else delete process.env.MONOMIND_HOOK_QUIET;
});

function makeHCtx(overrides = {}) {
  const cwd = overrides.CWD || os.tmpdir();
  return {
    hookInput: {},
    toolInput: {},
    args: [],
    prompt: 'implement the login feature',
    CWD: cwd,
    session: null,
    router: null,
    intelligence: null,
    isSimpleCommand: () => false,
    getMonographSuggestions: () => [],
    _getBudgetStatus: () => null,
    _getRecentEdits: () => [],
    _recordRecentEdit: () => {},
    _recordDecisionMarkers: () => {},
    _recordGraphTelemetry: () => {},
    _findAffectedTests: () => [],
    _maybeRebuildMonograph: () => {},
    _requireMonograph: () => null,
    addContext: () => {},
    _openMonographDb: () => null,
    scanMicroAgentTriggers: () => ({ matches: [], injectAgents: [], takeoverAgent: null }),
    runWithTimeout: async (fn) => {
      try {
        return await fn();
      } catch {
        return null;
      }
    },
    ...overrides,
  };
}

function loadRoute() {
  const p = path.resolve(__dirname, '../../.claude/helpers/handlers/route-handler.cjs');
  delete require.cache[p];
  return require(p);
}

function loadEdit() {
  const p = path.resolve(__dirname, '../../.claude/helpers/handlers/edit-handler.cjs');
  delete require.cache[p];
  return require(p);
}

async function capture(fn) {
  const lines = [];
  const origLog = console.log;
  const origWarn = console.warn;
  console.log = (...a) => lines.push(a.join(' '));
  console.warn = (...a) => lines.push(a.join(' '));
  try {
    await fn();
  } finally {
    console.log = origLog;
    console.warn = origWarn;
  }
  return lines;
}

// ── route-handler ─────────────────────────────────────────────────────────────

describe('route-handler', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-test-'));
    fs.mkdirSync(path.join(tmpDir, '.monomind'), { recursive: true });
  });
  afterEach(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  it('simple command writes last-route.json and returns early (no panel)', async () => {
    const hCtx = makeHCtx({
      CWD: tmpDir,
      prompt: '/ts',
      isSimpleCommand: () => true,
      hookInput: { commandName: '/ts' },
    });
    const lines = await capture(() => loadRoute().handle(hCtx));
    const routePath = path.join(tmpDir, '.monomind', 'last-route.json');
    expect(fs.existsSync(routePath)).toBe(true);
    const data = JSON.parse(fs.readFileSync(routePath, 'utf-8'));
    expect(data).toMatchObject({ agent: null, skill: '/ts' });
    expect(lines.find((l) => l.includes('monomind | Primary Recommendation'))).toBeUndefined();
  });

  it('routes without a router (registry pick only, no [INFO] banner)', async () => {
    const hCtx = makeHCtx({ CWD: tmpDir, router: null });
    const lines = await capture(() => loadRoute().handle(hCtx));
    expect(lines.join('\n')).not.toContain('[INFO] Router not available');
    expect(fs.existsSync(path.join(tmpDir, '.monomind', 'last-route.json'))).toBe(true);
  });

  it("ignores the router's agent when writing last-route.json", async () => {
    const hCtx = makeHCtx({
      CWD: tmpDir,
      router: {
        routeTask: () => ({ agent: 'coder', confidence: 0.9, reason: 'test', skillMatches: [] }),
      },
    });
    await capture(() => loadRoute().handle(hCtx));
    const data = JSON.parse(
      fs.readFileSync(path.join(tmpDir, '.monomind', 'last-route.json'), 'utf-8'),
    );
    expect(data.agent).toBeNull();
    expect(data.routeId).toBeDefined();
  });

  it('does not show primary recommendation panel (removed)', async () => {
    const hCtx = makeHCtx({
      CWD: tmpDir,
      router: {
        routeTask: () => ({
          agent: 'coder',
          confidence: 0.9,
          reason: 'keyword',
          skillMatches: [],
          specificAgents: [],
          extrasMatches: [],
        }),
      },
    });
    const lines = await capture(() => loadRoute().handle(hCtx));
    expect(lines.join('\n')).not.toContain('monomind | Primary Recommendation');
  });

  it('suppresses panel for low-confidence (<0.70) short prompt', async () => {
    const hCtx = makeHCtx({
      CWD: tmpDir,
      prompt: 'do stuff',
      router: {
        routeTask: () => ({
          agent: 'China E-Commerce Operator',
          confidence: 0.5,
          reason: 'keyword',
          skillMatches: [],
          specificAgents: [],
          extrasMatches: [],
        }),
      },
    });
    const lines = await capture(() => loadRoute().handle(hCtx));
    expect(lines.join('\n')).not.toContain('monomind | Primary Recommendation');
  });

  it('keeps [BUDGET_BREACHED] and [COST] out of model context (surfaced in statusline instead)', async () => {
    fs.mkdirSync(path.join(tmpDir, '.monomind', 'metrics'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, '.monomind', 'metrics', 'token-summary.json'),
      JSON.stringify({ todayCost: 120, todayCalls: 500, monthCost: 300 }),
    );
    const hCtx = makeHCtx({
      CWD: tmpDir,
      router: {
        routeTask: () => ({
          agent: 'coder',
          confidence: 0.9,
          reason: 'kw',
          skillMatches: [],
          specificAgents: [],
          extrasMatches: [],
        }),
      },
      _getBudgetStatus: () => ({
        alert: true,
        breached: true,
        spike: false,
        autoTuned: false,
        todayCost: 15,
        dailyLimit: 10,
        dailyPct: 150,
        monthCost: 100,
        monthlyLimit: 200,
        monthlyPct: 50,
      }),
    });
    const lines = await capture(() => loadRoute().handle(hCtx));
    const joined = lines.join('\n');
    expect(joined).not.toContain('[BUDGET_BREACHED]');
    expect(joined).not.toContain('[COST]');
  });

  it('gates [MONOGRAPH] Top files behind MONOMIND_ROUTE_GRAPH=1 (default off)', async () => {
    const mockDb = { prepare: () => ({ get: () => ({ c: 500 }) }) };
    const makeGraphCtx = () =>
      makeHCtx({
        CWD: tmpDir,
        router: {
          routeTask: () => ({
            agent: 'coder',
            confidence: 0.9,
            reason: 'kw',
            skillMatches: [],
            specificAgents: [],
            extrasMatches: [],
          }),
        },
        _openMonographDb: () => mockDb,
        _isGraphFresh: () => true,
        getMonographSuggestions: () => [
          { name: 'handleMCPMessage', label: 'Function', file: 'src/mcp.ts', startLine: 10 },
        ],
      });

    delete process.env.MONOMIND_ROUTE_GRAPH;
    const offLines = await capture(() => loadRoute().handle(makeGraphCtx()));
    expect(offLines.join('\n')).not.toContain('[MONOGRAPH]');

    process.env.MONOMIND_ROUTE_GRAPH = '1';
    try {
      const onLines = await capture(() => loadRoute().handle(makeGraphCtx()));
      expect(onLines.join('\n')).toContain('[MONOGRAPH] 500 nodes. Top files: handleMCPMessage');
    } finally {
      delete process.env.MONOMIND_ROUTE_GRAPH;
    }
  });

  it('logs [ROUTING_MODE] when swarm-config.json is present', async () => {
    fs.writeFileSync(
      path.join(tmpDir, '.monomind', 'swarm-config.json'),
      JSON.stringify({ topology: 'hierarchical' }),
    );
    const hCtx = makeHCtx({
      CWD: tmpDir,
      router: {
        routeTask: () => ({
          agent: 'coder',
          confidence: 0.9,
          reason: 'kw',
          skillMatches: [],
          specificAgents: [],
          extrasMatches: [],
        }),
      },
    });
    const lines = await capture(() => loadRoute().handle(hCtx));
    expect(lines.join('\n')).toContain('[ROUTING_MODE]');
    expect(lines.join('\n')).toContain('hierarchical');
  });

  it('does not log [ROUTING_MODE] when swarm-config.json is absent', async () => {
    const hCtx = makeHCtx({ CWD: tmpDir, router: null });
    const lines = await capture(() => loadRoute().handle(hCtx));
    expect(lines.join('\n')).not.toContain('[ROUTING_MODE]');
  });

  it('does not show MicroAgent TAKEOVER panel (removed)', async () => {
    const hCtx = makeHCtx({
      CWD: tmpDir,
      router: {
        routeTask: () => ({
          agent: 'coder',
          confidence: 0.9,
          reason: 'kw',
          skillMatches: [],
          specificAgents: [],
          extrasMatches: [],
        }),
      },
      scanMicroAgentTriggers: () => ({
        matches: [{ agentSlug: 'Database Optimizer', matchedText: 'sql query' }],
        injectAgents: [],
        takeoverAgent: 'Database Optimizer',
      }),
    });
    const lines = await capture(() => loadRoute().handle(hCtx));
    expect(lines.join('\n')).not.toContain('MicroAgent TAKEOVER');
  });
});

// ── edit-handler ──────────────────────────────────────────────────────────────

describe('edit-handler', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eh-test-'));
  });
  afterEach(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  it('does not log [OK] Edit recorded (token-efficiency: dropped per-edit noise)', async () => {
    const hCtx = makeHCtx({ CWD: tmpDir });
    const lines = await capture(() => loadEdit().handle(hCtx));
    expect(lines.find((l) => l.includes('[OK] Edit recorded'))).toBeFalsy();
  });

  it('calls session.metric("edits") when session is present', async () => {
    let metricCalled = false;
    const hCtx = makeHCtx({
      CWD: tmpDir,
      session: {
        metric: (k) => {
          if (k === 'edits') metricCalled = true;
        },
      },
    });
    await capture(() => loadEdit().handle(hCtx));
    expect(metricCalled).toBe(true);
  });

  it('calls _maybeRebuildMonograph on every edit', async () => {
    let called = false;
    const hCtx = makeHCtx({
      CWD: tmpDir,
      _maybeRebuildMonograph: () => {
        called = true;
      },
    });
    await capture(() => loadEdit().handle(hCtx));
    expect(called).toBe(true);
  });
});
