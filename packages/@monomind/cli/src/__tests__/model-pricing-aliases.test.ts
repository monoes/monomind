import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { estimateRatePer1M } from '../commands/org-run-preview.js';
import { DEFAULT_CLAUDE_MODEL, LATEST_FLOOR } from '../latest-models.js';
import { isBlockedModel } from '../model-guard.js';
import { VERCEL_PROVIDERS } from '../orgrt/vercel-providers.js';
import {
  getExactModelPrice,
  getModelPrice,
  MODEL_DEFAULTS,
  MODEL_PRICING,
} from '../pricing/model-pricing.js';
import { _tokCost, _tokPrice, collectTokens } from '../ui/collector.mjs';
import { _sjCalcCost } from '../ui/server.mjs';
import { _sjGetPricing } from '../ui/server-pricing.mjs';
import { handleRoutesData } from '../ui/server-routes-data.mjs';
import { handleRoutesEvents } from '../ui/server-routes-events.mjs';
import { pathToSlug } from '../ui/server-slug.mjs';

const require = createRequire(import.meta.url);
const REPO_ROOT = join(__dirname, '..', '..', '..', '..', '..');

describe('model-pricing short-name aliases point at the current Claude models', () => {
  it('MODEL_DEFAULTS resolve to the current family (sonnet = DEFAULT_CLAUDE_MODEL)', () => {
    expect(MODEL_DEFAULTS.sonnet).toBe(DEFAULT_CLAUDE_MODEL);
    expect(MODEL_DEFAULTS.opus).toBe(LATEST_FLOOR.claude.opus);
    expect(MODEL_DEFAULTS.haiku).toBe('claude-haiku-5-5');
  });

  it('aliases price as their current model in all four pricing tables', () => {
    expect(getModelPrice('sonnet')).toBe(MODEL_PRICING[DEFAULT_CLAUDE_MODEL]);
    expect(getModelPrice('opus')).toBe(MODEL_PRICING[LATEST_FLOOR.claude.opus]);
    expect(getModelPrice('haiku')).toBe(MODEL_PRICING['claude-haiku-4-5']);

    expect(_tokPrice('sonnet')).toEqual(MODEL_PRICING['claude-sonnet-5-6']);
    expect(_tokPrice('opus')).toEqual(MODEL_PRICING['claude-opus-5-6']);

    const usage = { input_tokens: 1_000_000, cache_read_input_tokens: 1_000_000 };
    expect(_sjCalcCost('sonnet', usage)).toBeCloseTo(
      1_000_000 * (MODEL_PRICING['claude-sonnet-5-6'].in + MODEL_PRICING['claude-sonnet-5-6'].cr),
      6,
    );
    expect(_sjCalcCost('opus', usage)).toBeCloseTo(
      1_000_000 * (MODEL_PRICING['claude-opus-5-6'].in + MODEL_PRICING['claude-opus-5-6'].cr),
      6,
    );

    const tracker = require(join(REPO_ROOT, '.claude/helpers/token-tracker.cjs'));
    expect(tracker.getModelCosts('sonnet')).toMatchObject(MODEL_PRICING['claude-sonnet-5-6']);
    expect(tracker.getModelCosts('opus')).toMatchObject(MODEL_PRICING['claude-opus-5-6']);
  });

  it('every unblocked LATEST_FLOOR id has an exact price', () => {
    for (const [runtime, families] of Object.entries(LATEST_FLOOR)) {
      for (const [family, rawId] of Object.entries(families)) {
        if (isBlockedModel(rawId)) continue;
        const id = runtime === 'antigravity' ? rawId.replace(/-(low|medium|high)$/, '') : rawId;
        const price = getExactModelPrice(id);
        expect(price, `${runtime}.${family} (${id})`).not.toBeNull();
      }
    }
  });

  it('the default model of openai, anthropic and google each has an exact price', () => {
    for (const vendor of ['openai', 'anthropic', 'google'] as const) {
      const id = VERCEL_PROVIDERS[vendor].defaultModel;
      expect(getExactModelPrice(id, '2026-12-27'), `${vendor} (${id})`).not.toBeNull();
    }
  });

  it('prices claude-opus-5-6 and claude-opus-4-8 at their current rates', () => {
    const opus56 = getExactModelPrice('claude-opus-5-6');
    expect(opus56).not.toBeNull();
    expect(opus56?.in).toBe(4e-6);
    expect(opus56?.out).toBe(20e-6);
    expect(opus56?.cw).toBe(5e-6);
    expect(opus56?.cr).toBe(0.2e-6);

    const opus48 = getExactModelPrice('claude-opus-4-8');
    expect(opus48).not.toBeNull();
    expect(opus48?.out).toBe(25e-6);
  });

  it('strips trailing [1m] in all four pricing tables', () => {
    const expected = MODEL_PRICING['claude-opus-5-6'];
    expect(expected).toBeDefined();
    expect(getExactModelPrice('claude-opus-5-6[1m]')).toEqual(expected);
    expect(getModelPrice('claude-opus-5-6[1m]')).toEqual(expected);
    expect(_tokPrice('claude-opus-5-6[1m]')).toEqual(expected);

    const usage = {
      input_tokens: 1_000_000,
      output_tokens: 0,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 1_000_000,
    };
    const expectedCost = 1_000_000 * expected.in + 1_000_000 * expected.cr;
    expect(_sjCalcCost('claude-opus-5-6[1m]', usage)).toBeCloseTo(expectedCost, 6);

    const tracker = require(join(REPO_ROOT, '.claude/helpers/token-tracker.cjs'));
    expect(tracker.getModelCosts('claude-opus-5-6[1m]')).toMatchObject(expected);
  });

  it('prefers the longest matching key across prefix/substring lookups', () => {
    expect(getModelPrice('gpt-4o-mini-2024')).toEqual(MODEL_PRICING['gpt-4o-mini']);
    expect(getModelPrice('gpt-5.4-mini-20260101')).toEqual(MODEL_PRICING['gpt-5.4-mini']);
    expect(_tokPrice('gpt-4o-mini-2024')).toEqual(MODEL_PRICING['gpt-4o-mini']);
    expect(_tokPrice('gpt-5.4-mini-20260101')).toEqual(MODEL_PRICING['gpt-5.4-mini']);

    const tracker = require(join(REPO_ROOT, '.claude/helpers/token-tracker.cjs'));
    expect(tracker.getModelCosts('gpt-4o-mini-2024')).toMatchObject(MODEL_PRICING['gpt-4o-mini']);
    expect(tracker.getModelCosts('gpt-5.4-mini-20260101')).toMatchObject(
      MODEL_PRICING['gpt-5.4-mini'],
    );
  });

  it('keeps pricing rows for superseded ids so historical sessions still cost', () => {
    expect(getModelPrice('claude-sonnet-4-6')).toBe(MODEL_PRICING['claude-sonnet-4-6']);
    expect(getModelPrice('claude-opus-4-6')).toBe(MODEL_PRICING['claude-opus-4-6']);
  });

  it('prices claude-haiku-5-5 at its base tier, with or without a date suffix', () => {
    const row = { in: 0.1e-6, out: 0.5e-6, cw: 0.125e-6, cr: 0.01e-6 };
    expect(getModelPrice('claude-haiku-5-5')).toEqual(row);
    expect(getModelPrice('claude-haiku-5-5-20261001')).toEqual(row);
  });

  it('prices the gemini-3.8-flash and gemini-3.6-flash effort ids from their base rows', () => {
    const row = { in: 0.75e-6, out: 3.75e-6, cw: 0.75e-6, cr: 0.075e-6 };
    const before = '2026-12-27';
    expect(MODEL_PRICING['gemini-3.8-flash']).toMatchObject(row);
    expect(MODEL_PRICING['gemini-3.6-flash']).toMatchObject(row);
    expect(getModelPrice('gemini-3.8-flash-high', before)).toMatchObject(row);
    expect(getModelPrice('gemini-3.8-flash-low', before)).toMatchObject(row);
    expect(getModelPrice('gemini-3.6-flash-high', before)).toMatchObject(row);
  });

  it('the org run cost estimate prices effort ids by prefix and keeps overrides first', () => {
    const flashRate = getModelPrice('gemini-3.8-flash')!.out * 1_000_000;
    expect(estimateRatePer1M('gemini-3.8-flash-high')).toBeCloseTo(flashRate);
    expect(estimateRatePer1M('gemini-3.8-flash-low')).toBeCloseTo(flashRate);
    expect(estimateRatePer1M('gemini-3.6-flash-high')).toBeCloseTo(flashRate);
    expect(estimateRatePer1M('gemini-3.8-flash-high', { 'gemini-3.8-flash-high': 9 })).toBe(9);
    expect(estimateRatePer1M('no-such-model')).toBe(10);
  });
});

describe('scheduled model price changes (next.from and at date)', () => {
  const tracker = require(join(REPO_ROOT, '.claude/helpers/token-tracker.cjs'));

  it('prices gemini-3.8-flash and gemini-3.6-flash at 0.75/3.75 before 2027-01-01 and 1.5/7.5 from 2027-01-01', () => {
    const dec = '2026-12-31';
    const jan = '2027-01-02';
    const oldRow = { in: 0.75e-6, out: 3.75e-6, cw: 0.75e-6, cr: 0.075e-6 };
    const newRow = { in: 1.5e-6, out: 7.5e-6, cw: 1.5e-6, cr: 0.15e-6 };

    for (const id of ['gemini-3.8-flash', 'gemini-3.6-flash']) {
      expect(getExactModelPrice(id, dec)).toMatchObject(oldRow);
      expect(getExactModelPrice(id, jan)).toMatchObject(newRow);
      expect(getModelPrice(`${id}-high`, dec)).toMatchObject(oldRow);
      expect(getModelPrice(`${id}-high`, jan)).toMatchObject(newRow);
      expect(_tokPrice(id, dec)).toMatchObject(oldRow);
      expect(_tokPrice(id, jan)).toMatchObject(newRow);
      expect(_sjGetPricing(id, dec)).toMatchObject(oldRow);
      expect(_sjGetPricing(id, jan)).toMatchObject(newRow);
      expect(tracker.getModelCosts(id, dec)).toMatchObject({ ...oldRow, fast: 1 });
      expect(tracker.getModelCosts(id, jan)).toMatchObject({ ...newRow, fast: 1 });
    }

    const usage = { input_tokens: 1_000_000, output_tokens: 1_000_000 };
    expect(_tokCost('gemini-3.8-flash', usage, '2026-12-31T23:00:00Z')).toBeCloseTo(4.5, 6);
    expect(_tokCost('gemini-3.8-flash', usage, '2027-01-02T00:00:00Z')).toBeCloseTo(9.0, 6);
    expect(_sjCalcCost('gemini-3.8-flash', usage, '2026-12-31T23:00:00Z')).toBeCloseTo(4.5, 6);
    expect(_sjCalcCost('gemini-3.8-flash', usage, '2027-01-02T00:00:00Z')).toBeCloseTo(9.0, 6);
  });

  it('applies the 2027-01-12 cache-write fee to gemini-4-carbon, -neon and -hydrogen, leaving gemini-helium unchanged', () => {
    const before = '2027-01-11';
    const after = '2027-01-12';
    const cases: Array<[string, number, number]> = [
      ['gemini-4-carbon', 4e-6, 5e-6],
      ['gemini-4-neon', 3e-6, 3.75e-6],
      ['gemini-4-hydrogen', 1.5e-6, 1.875e-6],
    ];
    for (const [id, cwBefore, cwAfter] of cases) {
      expect(getExactModelPrice(id, before)?.cw).toBe(cwBefore);
      expect(getExactModelPrice(id, after)?.cw).toBe(cwAfter);
      expect(_tokPrice(id, before)?.cw).toBe(cwBefore);
      expect(_tokPrice(id, after)?.cw).toBe(cwAfter);
      expect(_sjGetPricing(id, before)?.cw).toBe(cwBefore);
      expect(_sjGetPricing(id, after)?.cw).toBe(cwAfter);
      expect(tracker.getModelCosts(id, before)?.cw).toBe(cwBefore);
      expect(tracker.getModelCosts(id, after)?.cw).toBe(cwAfter);
    }

    expect(MODEL_PRICING['gemini-helium'].next).toBeUndefined();
    expect(getExactModelPrice('gemini-helium', before)?.cw).toBe(1.5e-6);
    expect(getExactModelPrice('gemini-helium', after)?.cw).toBe(1.5e-6);
    expect(getExactModelPrice('gemini-helium', '2027-02-01')?.cw).toBe(1.5e-6);
  });
});

describe('prefix matching suffix rules and pro rows', () => {
  const tracker = require(join(REPO_ROOT, '.claude/helpers/token-tracker.cjs'));
  const at = '2026-12-27';

  it('rejects other model variants (-pro, -mini, -nano, -lite, -flash) in all four tables', () => {
    const unpricedVariants = [
      'gpt-5.2-pro',
      'gpt-5.5-mini',
      'gpt-5.5-nano',
      'gemini-3.8-flash-lite',
      'gemini-4-carbon-flash',
      'claude-opus-4-9',
      'openai/gpt-5.2-pro',
      'google/gemini-3.8-flash-lite',
    ];
    for (const id of unpricedVariants) {
      expect(getModelPrice(id, at), `model-pricing ${id}`).toBeNull();
      expect(_tokPrice(id, at), `collector ${id}`).toBeNull();
      expect(_sjGetPricing(id, at), `server-pricing ${id}`).toBeNull();
      expect(tracker.getModelCosts(id, at), `token-tracker ${id}`).toBeNull();
    }
  });

  it('allows date, version, and effort suffixes (and provider prefixes) in all four tables', () => {
    const allowed: Array<[string, string]> = [
      ['gpt-5.4-20260115', 'gpt-5.4'],
      ['gpt-5.4-2026-03-05', 'gpt-5.4'],
      ['gpt-5.4-latest', 'gpt-5.4'],
      ['gpt-5.4-preview', 'gpt-5.4'],
      ['gpt-5.4@20260115', 'gpt-5.4'],
      ['gemini-3.8-flash-high', 'gemini-3.8-flash'],
      ['us.anthropic.claude-sonnet-4-6-v1:0', 'claude-sonnet-4-6'],
      ['anthropic/claude-sonnet-5-6', 'claude-sonnet-5-6'],
    ];
    for (const [raw, canonical] of allowed) {
      const expected = getExactModelPrice(canonical, at)!;
      expect(getModelPrice(raw, at), `model-pricing ${raw}`).toEqual(expected);
      expect(_tokPrice(raw, at), `collector ${raw}`).toEqual(expected);
      expect(_sjGetPricing(raw, at), `server-pricing ${raw}`).toEqual(expected);
      expect(tracker.getModelCosts(raw, at), `token-tracker ${raw}`).toMatchObject(expected);
    }
  });

  it('prices gpt-5.4-pro and gpt-5.5-pro at $30/$180 per 1M in all four tables', () => {
    const proRow = { in: 30e-6, out: 180e-6, cw: 30e-6, cr: 30e-6 };
    for (const id of ['gpt-5.4-pro', 'gpt-5.5-pro']) {
      expect(getExactModelPrice(id, at), `exact ${id}`).toEqual(proRow);
      expect(getModelPrice(id, at), `model-pricing ${id}`).toEqual(proRow);
      expect(_tokPrice(id, at), `collector ${id}`).toEqual(proRow);
      expect(_sjGetPricing(id, at), `server-pricing ${id}`).toEqual(proRow);
      expect(tracker.getModelCosts(id, at), `token-tracker ${id}`).toEqual({ ...proRow, fast: 1 });
    }
  });

  it('resolves every supported id form and rejects unpriced ids in all four tables', () => {
    const cases: Array<[string, { in: number; out: number; cw: number; cr: number } | null]> = [
      // Canonical, alias, [1m], @version, dated, latest/preview, effort, provider/ARN
      ['claude-sonnet-4-6', { in: 3e-6, out: 15e-6, cw: 3.75e-6, cr: 0.3e-6 }],
      ['sonnet', { in: 2e-6, out: 10e-6, cw: 2.5e-6, cr: 0.1e-6 }],
      ['opus', { in: 4e-6, out: 20e-6, cw: 5e-6, cr: 0.2e-6 }],
      ['haiku', { in: 1e-6, out: 5e-6, cw: 1.25e-6, cr: 0.1e-6 }],
      ['fable', { in: 10e-6, out: 50e-6, cw: 12.5e-6, cr: 0.25e-6 }],
      ['claude-opus-5-6[1m]', { in: 4e-6, out: 20e-6, cw: 5e-6, cr: 0.2e-6 }],
      ['claude-sonnet-4@latest', { in: 3e-6, out: 15e-6, cw: 3.75e-6, cr: 0.3e-6 }],
      ['gpt-5.4@20260115', { in: 2.5e-6, out: 15e-6, cw: 2.5e-6, cr: 0.25e-6 }],
      ['gpt-5.4-2026-03-05', { in: 2.5e-6, out: 15e-6, cw: 2.5e-6, cr: 0.25e-6 }],
      ['gpt-5.4-latest', { in: 2.5e-6, out: 15e-6, cw: 2.5e-6, cr: 0.25e-6 }],
      ['gemini-2.5-pro-preview-05-06', { in: 1.25e-6, out: 10e-6, cw: 1.25e-6, cr: 0.315e-6 }],
      ['gemini-3.8-flash-high', { in: 0.75e-6, out: 3.75e-6, cw: 0.75e-6, cr: 0.075e-6 }],
      ['us.anthropic.claude-sonnet-4-6-v1:0', { in: 3e-6, out: 15e-6, cw: 3.75e-6, cr: 0.3e-6 }],
      ['global.anthropic.claude-opus-4-6-v1:0', { in: 5e-6, out: 25e-6, cw: 6.25e-6, cr: 0.5e-6 }],
      [
        'arn:aws:bedrock:us-east-1::foundation-model/anthropic.claude-sonnet-4-6-v1:0',
        { in: 3e-6, out: 15e-6, cw: 3.75e-6, cr: 0.3e-6 },
      ],
      // Claude -0 aliases
      ['claude-sonnet-4-0', { in: 3e-6, out: 15e-6, cw: 3.75e-6, cr: 0.3e-6 }],
      ['claude-opus-4-0', { in: 15e-6, out: 75e-6, cw: 18.75e-6, cr: 1.5e-6 }],
      ['anthropic/claude-sonnet-4-0', { in: 3e-6, out: 15e-6, cw: 3.75e-6, cr: 0.3e-6 }],
      ['claude-sonnet-4-0[1m]', { in: 3e-6, out: 15e-6, cw: 3.75e-6, cr: 0.3e-6 }],
      ['us.anthropic.claude-opus-4-0-v1:0', { in: 15e-6, out: 75e-6, cw: 18.75e-6, cr: 1.5e-6 }],
      // Dotted Claude versions
      ['anthropic/claude-sonnet-4.5', { in: 3e-6, out: 15e-6, cw: 3.75e-6, cr: 0.3e-6 }],
      ['anthropic/claude-opus-4.1', { in: 15e-6, out: 75e-6, cw: 18.75e-6, cr: 1.5e-6 }],
      ['claude-opus-4.6', { in: 5e-6, out: 25e-6, cw: 6.25e-6, cr: 0.5e-6 }],
      ['claude-haiku-4.5', { in: 1e-6, out: 5e-6, cw: 1.25e-6, cr: 0.1e-6 }],
      ['anthropic/claude-3.7-sonnet', { in: 3e-6, out: 15e-6, cw: 3.75e-6, cr: 0.3e-6 }],
      ['claude-sonnet-4.0', { in: 3e-6, out: 15e-6, cw: 3.75e-6, cr: 0.3e-6 }],
      // Variant tags (-thinking, :thinking, :beta, -exp-<date>)
      ['anthropic/claude-sonnet-4:thinking', { in: 3e-6, out: 15e-6, cw: 3.75e-6, cr: 0.3e-6 }],
      ['anthropic/claude-sonnet-4:beta', { in: 3e-6, out: 15e-6, cw: 3.75e-6, cr: 0.3e-6 }],
      ['anthropic/claude-sonnet-4.5:thinking', { in: 3e-6, out: 15e-6, cw: 3.75e-6, cr: 0.3e-6 }],
      ['claude-sonnet-4-6-thinking', { in: 3e-6, out: 15e-6, cw: 3.75e-6, cr: 0.3e-6 }],
      ['claude-opus-4-6-thinking', { in: 5e-6, out: 25e-6, cw: 6.25e-6, cr: 0.5e-6 }],
      ['gemini-2.5-pro-exp-03-25', { in: 1.25e-6, out: 10e-6, cw: 1.25e-6, cr: 0.315e-6 }],
      ['google/gemini-2.5-pro-exp-03-25', { in: 1.25e-6, out: 10e-6, cw: 1.25e-6, cr: 0.315e-6 }],
      // Explicit codex rows
      ['gpt-5.1-codex', { in: 1.25e-6, out: 10e-6, cw: 1.25e-6, cr: 0.125e-6 }],
      ['gpt-5.1-codex-max', { in: 1.25e-6, out: 10e-6, cw: 1.25e-6, cr: 0.125e-6 }],
      ['gpt-5.2-codex', { in: 1.75e-6, out: 14e-6, cw: 1.75e-6, cr: 0.175e-6 }],
      ['openai/gpt-5.2-codex', { in: 1.75e-6, out: 14e-6, cw: 1.75e-6, cr: 0.175e-6 }],
      // Must stay unpriced
      ['gpt-5-0', null],
      ['gpt-5.4-0', null],
      ['gemini-2.5-pro-0', null],
      ['claude-opus-4-9', null],
      ['claude-opus-4.9', null],
      ['gpt-5.1-codex-mini', null],
      ['gpt-5.2-codex-mini', null],
      ['gpt-5.2-pro', null],
      ['gpt-5.5-mini', null],
      ['gpt-5.5-nano', null],
      ['gemini-3.8-flash-lite', null],
      ['gemini-2.5-pro-exp', null],
      ['gemini-2.5-pro-exp-mini', null],
      ['claude-sonnet-4:free', null],
      ['unknown-model', null],
    ];

    for (const [id, expected] of cases) {
      if (expected === null) {
        expect(getModelPrice(id, at), `model-pricing ${id}`).toBeNull();
        expect(_tokPrice(id, at), `collector ${id}`).toBeNull();
        expect(_sjGetPricing(id, at), `server-pricing ${id}`).toBeNull();
        expect(tracker.getModelCosts(id, at), `token-tracker ${id}`).toBeNull();
      } else {
        expect(getModelPrice(id, at), `model-pricing ${id}`).toMatchObject(expected);
        expect(_tokPrice(id, at), `collector ${id}`).toMatchObject(expected);
        expect(_sjGetPricing(id, at), `server-pricing ${id}`).toMatchObject(expected);
        expect(tracker.getModelCosts(id, at), `token-tracker ${id}`).toMatchObject(expected);
      }
    }

    // Confirmed codex ids are exact rows, while -codex-mini is unpriced.
    expect(getExactModelPrice('gpt-5.1-codex', at)).toEqual({
      in: 1.25e-6,
      out: 10e-6,
      cw: 1.25e-6,
      cr: 0.125e-6,
    });
    expect(getExactModelPrice('gpt-5.1-codex-max', at)).toEqual({
      in: 1.25e-6,
      out: 10e-6,
      cw: 1.25e-6,
      cr: 0.125e-6,
    });
    expect(getExactModelPrice('gpt-5.2-codex', at)).toEqual({
      in: 1.75e-6,
      out: 14e-6,
      cw: 1.75e-6,
      cr: 0.175e-6,
    });
    expect(getExactModelPrice('gpt-5.1-codex-mini', at)).toBeNull();
  });
});

describe('dashboard routes and collector preserve record timestamps across rate switches', () => {
  let home: string;
  let projDir: string;

  function fakeRes() {
    const res = {
      status: 0,
      headers: {} as Record<string, string>,
      body: '',
      writeHead(s: number, h?: Record<string, string>) {
        res.status = s;
        res.headers = h || {};
      },
      end(b?: string) {
        res.body = b || '';
      },
    };
    return res;
  }

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'pricing-ts-home-'));
    projDir = join(home, 'proj');
    mkdirSync(projDir, { recursive: true });
    vi.stubEnv('HOME', home);
    vi.stubEnv('CLAUDE_CONFIG_DIR', '');

    const slugDir = join(home, '.claude', 'projects', pathToSlug(projDir));
    mkdirSync(slugDir, { recursive: true });
    const decTs = '2026-12-31T23:00:00Z';
    const sessionFile = join(slugDir, 'dec-session.jsonl');
    const entries = [
      { type: 'user', timestamp: decTs, message: { role: 'user', content: 'december turn' } },
      {
        type: 'assistant',
        timestamp: decTs,
        message: {
          model: 'gemini-3.8-flash',
          content: [],
          usage: {
            input_tokens: 1_000_000,
            output_tokens: 0,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
          },
        },
      },
    ];
    writeFileSync(sessionFile, `${entries.map((e) => JSON.stringify(e)).join('\n')}\n`);
    const mtime = new Date('2026-12-31T23:00:00Z');
    utimesSync(sessionFile, mtime, mtime);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  it('keeps December pricing when collector and dashboard routes read the log in January', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2027-01-02T12:00:00Z'));

    // Collector (collectTokens -> _tokCost with entry.timestamp)
    const collected = collectTokens(projDir, 14);
    expect(collected.rows).toHaveLength(1);
    expect(collected.rows[0].cost).toBeCloseTo(0.75, 6);
    const decDay = collected.daily.find((d: { date: string }) => d.date === '2026-12-31');
    expect(decDay?.cost).toBeCloseTo(0.75, 6);

    // Dashboard route GET /api/session-journal (server-routes-data.mjs -> _sjCalcCost with e.timestamp)
    const journalRes = fakeRes();
    const q = `dir=${encodeURIComponent(projDir)}`;
    await handleRoutesData(
      { method: 'GET', url: `/api/session-journal?${q}` },
      journalRes,
      '/api/session-journal',
      '',
      { projectDir: projDir },
    );
    expect(journalRes.status).toBe(200);
    const journal = JSON.parse(journalRes.body);
    expect(journal.sessions).toHaveLength(1);
    expect(journal.sessions[0].totalCost).toBeCloseTo(0.75, 6);

    // Dashboard route GET /api/project-costs (server-routes-events.mjs -> _sjCalcCost with e.timestamp)
    const costsRes = fakeRes();
    await handleRoutesEvents(
      { method: 'GET', url: '/api/project-costs' },
      costsRes,
      '/api/project-costs',
      '',
      { projectDir: projDir },
    );
    expect(costsRes.status).toBe(200);
    const costs = JSON.parse(costsRes.body);
    expect(costs.projects).toHaveLength(1);
    expect(costs.projects[0].cost).toBeCloseTo(0.75, 6);
  });
});
