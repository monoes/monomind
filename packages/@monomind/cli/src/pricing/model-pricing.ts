/**
 * Single source-of-truth for Claude and third-party model pricing.
 *
 * All values are cost PER TOKEN:
 *   in  — input tokens
 *   out — output tokens
 *   cw  — cache-write tokens
 *   cr  — cache-read tokens
 *
 * Consumers: src/ui/collector.mjs and src/ui/server.mjs both
 * derive their inline pricing tables from this canonical list.
 */
import { DEFAULT_CLAUDE_MODEL, LATEST_FLOOR } from '../latest-models.js';

export interface ScheduledPrice {
  /** UTC date (YYYY-MM-DD) when these rates take effect (inclusive). */
  from: string;
  in: number;
  out: number;
  cw: number;
  cr: number;
}

export interface ModelPrice {
  in: number;
  out: number;
  cw: number;
  cr: number;
  next?: ScheduledPrice;
}

/**
 * Canonical pricing map — union of all models across every pricing table in
 * this repo (this file, src/ui/collector.mjs, src/ui/server-pricing.mjs, and
 * .claude/helpers/token-tracker.cjs). Those plain JS/CJS modules cannot
 * `import` this `.ts` module directly, so they carry their own hand-synced
 * copies of this table; `src/__tests__/pricing-parity.test.ts` asserts they
 * all match on both keys and values.
 *
 * Limit: rows store short-context base tiers only; long-prompt surcharges
 * (GPT >272K input, Gemini 3.1 Pro >200K, Claude Haiku 5.5 >100K at 5x) are
 * not modeled here, so costs and budgets under-count long prompts.
 */
export const MODEL_PRICING: Record<string, ModelPrice> = {
  // ── Fable & Opus ────────────────────────────────────────────────────────────
  'claude-fable-5-2': { in: 8e-6, out: 40e-6, cw: 10e-6, cr: 0.2e-6 },
  'claude-fable-5-1': { in: 10e-6, out: 50e-6, cw: 12.5e-6, cr: 0.25e-6 },
  'claude-fable-5': { in: 10e-6, out: 50e-6, cw: 12.5e-6, cr: 1e-6 },
  'claude-opus-5-6': { in: 4e-6, out: 20e-6, cw: 5e-6, cr: 0.2e-6 },
  'claude-opus-5-5': { in: 4e-6, out: 20e-6, cw: 5e-6, cr: 0.2e-6 },
  'claude-opus-5': { in: 5e-6, out: 25e-6, cw: 6.25e-6, cr: 0.5e-6 },
  'claude-opus-4-8': { in: 5e-6, out: 25e-6, cw: 6.25e-6, cr: 0.5e-6 },
  'claude-opus-4-7': { in: 5e-6, out: 25e-6, cw: 6.25e-6, cr: 0.5e-6 },
  'claude-opus-4-6': { in: 5e-6, out: 25e-6, cw: 6.25e-6, cr: 0.5e-6 },
  'claude-opus-4-5': { in: 5e-6, out: 25e-6, cw: 6.25e-6, cr: 0.5e-6 },
  'claude-opus-4-1': { in: 15e-6, out: 75e-6, cw: 18.75e-6, cr: 1.5e-6 },
  'claude-opus-4': { in: 15e-6, out: 75e-6, cw: 18.75e-6, cr: 1.5e-6 },
  // ── Sonnet ──────────────────────────────────────────────────────────────────
  'claude-sonnet-5-6': { in: 2e-6, out: 10e-6, cw: 2.5e-6, cr: 0.1e-6 },
  'claude-sonnet-5-5': { in: 2e-6, out: 10e-6, cw: 2.5e-6, cr: 0.1e-6 },
  'claude-sonnet-5': { in: 2e-6, out: 10e-6, cw: 2.5e-6, cr: 0.2e-6 },
  'claude-sonnet-4-6': { in: 3e-6, out: 15e-6, cw: 3.75e-6, cr: 0.3e-6 },
  'claude-sonnet-4-5': { in: 3e-6, out: 15e-6, cw: 3.75e-6, cr: 0.3e-6 },
  'claude-sonnet-4': { in: 3e-6, out: 15e-6, cw: 3.75e-6, cr: 0.3e-6 },
  'claude-3-7-sonnet': { in: 3e-6, out: 15e-6, cw: 3.75e-6, cr: 0.3e-6 },
  'claude-3-5-sonnet': { in: 3e-6, out: 15e-6, cw: 3.75e-6, cr: 0.3e-6 },
  // ── Haiku ───────────────────────────────────────────────────────────────────
  // Base tier (prompts up to 100K tokens); beyond 100K it is $0.50 / $2.50 per
  // 1M, which this flat table cannot express.
  'claude-haiku-5-5': { in: 0.1e-6, out: 0.5e-6, cw: 0.125e-6, cr: 0.01e-6 },
  'claude-haiku-4-5': { in: 1e-6, out: 5e-6, cw: 1.25e-6, cr: 0.1e-6 },
  'claude-haiku-4': { in: 0.8e-6, out: 4e-6, cw: 1e-6, cr: 0.08e-6 },
  'claude-3-5-haiku': { in: 0.8e-6, out: 4e-6, cw: 1e-6, cr: 0.08e-6 },
  // ── OpenAI ──────────────────────────────────────────────────────────────────
  'gpt-6.3-astra': { in: 8e-6, out: 40e-6, cw: 10e-6, cr: 0.4e-6 },
  'gpt-6.2-astra': { in: 8e-6, out: 40e-6, cw: 10e-6, cr: 0.4e-6 },
  'gpt-6-astra': { in: 10e-6, out: 50e-6, cw: 12.5e-6, cr: 1e-6 },
  'gpt-6.2-sol': { in: 2e-6, out: 10e-6, cw: 2.5e-6, cr: 0.1e-6 },
  'gpt-6.1-sol': { in: 2e-6, out: 10e-6, cw: 2.5e-6, cr: 0.1e-6 },
  'gpt-6-sol': { in: 2e-6, out: 10e-6, cw: 2.5e-6, cr: 0.2e-6 },
  'gpt-6.1-terra': { in: 1e-6, out: 5e-6, cw: 1.25e-6, cr: 0.05e-6 },
  'gpt-6-luna': { in: 0.1e-6, out: 0.5e-6, cw: 0.125e-6, cr: 0.01e-6 },
  'gpt-5.6-sol': { in: 5e-6, out: 30e-6, cw: 6.25e-6, cr: 0.5e-6 },
  'gpt-5.6-terra': { in: 2e-6, out: 12e-6, cw: 2.5e-6, cr: 0.2e-6 },
  'gpt-5.6-luna': { in: 0.2e-6, out: 1.2e-6, cw: 0.25e-6, cr: 0.02e-6 },
  'gpt-5.5': { in: 5e-6, out: 30e-6, cw: 5e-6, cr: 0.5e-6 },
  'gpt-5.5-pro': { in: 30e-6, out: 180e-6, cw: 30e-6, cr: 30e-6 },
  'gpt-5.4': { in: 2.5e-6, out: 15e-6, cw: 2.5e-6, cr: 0.25e-6 },
  'gpt-5.4-pro': { in: 30e-6, out: 180e-6, cw: 30e-6, cr: 30e-6 },
  'gpt-5.4-mini': { in: 0.75e-6, out: 4.5e-6, cw: 0.75e-6, cr: 0.075e-6 },
  'gpt-5.4-nano': { in: 0.2e-6, out: 1.25e-6, cw: 0.2e-6, cr: 0.02e-6 },
  'gpt-5.2-codex': { in: 1.75e-6, out: 14e-6, cw: 1.75e-6, cr: 0.175e-6 },
  'gpt-5.2': { in: 1.75e-6, out: 14e-6, cw: 1.75e-6, cr: 0.175e-6 },
  'gpt-5.1-codex-max': { in: 1.25e-6, out: 10e-6, cw: 1.25e-6, cr: 0.125e-6 },
  'gpt-5.1-codex': { in: 1.25e-6, out: 10e-6, cw: 1.25e-6, cr: 0.125e-6 },
  'gpt-5.1': { in: 1.25e-6, out: 10e-6, cw: 1.25e-6, cr: 0.125e-6 },
  'gpt-5': { in: 2.5e-6, out: 10e-6, cw: 2.5e-6, cr: 1.25e-6 },
  'gpt-4o': { in: 2.5e-6, out: 10e-6, cw: 2.5e-6, cr: 1.25e-6 },
  'gpt-4o-mini': { in: 0.15e-6, out: 0.6e-6, cw: 0.15e-6, cr: 0.075e-6 },
  // ── Google ──────────────────────────────────────────────────────────────────
  'gemini-4-carbon': {
    in: 4e-6,
    out: 20e-6,
    cw: 4e-6,
    cr: 0.2e-6,
    next: { from: '2027-01-12', in: 4e-6, out: 20e-6, cw: 5e-6, cr: 0.2e-6 },
  },
  'gemini-4-neon': {
    in: 3e-6,
    out: 15e-6,
    cw: 3e-6,
    cr: 0.15e-6,
    next: { from: '2027-01-12', in: 3e-6, out: 15e-6, cw: 3.75e-6, cr: 0.15e-6 },
  },
  'gemini-4-hydrogen': {
    in: 1.5e-6,
    out: 7.5e-6,
    cw: 1.5e-6,
    cr: 0.075e-6,
    next: { from: '2027-01-12', in: 1.5e-6, out: 7.5e-6, cw: 1.875e-6, cr: 0.075e-6 },
  },
  'gemini-helium': { in: 1.5e-6, out: 7.5e-6, cw: 1.5e-6, cr: 0.075e-6 },
  // Also prices the -high/-low effort ids by prefix. Doubles to $1.50 / $7.50 (cache read $0.15) per 1M on 2027-01-01.
  'gemini-3.8-flash': {
    in: 0.75e-6,
    out: 3.75e-6,
    cw: 0.75e-6,
    cr: 0.075e-6,
    next: { from: '2027-01-01', in: 1.5e-6, out: 7.5e-6, cw: 1.5e-6, cr: 0.15e-6 },
  },
  'gemini-3.6-flash': {
    in: 0.75e-6,
    out: 3.75e-6,
    cw: 0.75e-6,
    cr: 0.075e-6,
    next: { from: '2027-01-01', in: 1.5e-6, out: 7.5e-6, cw: 1.5e-6, cr: 0.15e-6 },
  },
  'gemini-3.1-pro-preview': { in: 2e-6, out: 12e-6, cw: 2e-6, cr: 0.2e-6 },
  'gemini-2.5-pro': { in: 1.25e-6, out: 10e-6, cw: 1.25e-6, cr: 0.315e-6 },
};

const _SORTED_KEYS = Object.keys(MODEL_PRICING).sort((a, b) => b.length - a.length);

/** Suffixes that may follow a canonical model key on a prefix match (dates,
 *  versions, effort tiers, variant tags). Other variants (-pro, -mini, -nano,
 *  -lite, -flash) are distinct models and stay unpriced unless listed explicitly. */
const _ALLOWED_SUFFIX_RE =
  /^(?:-(?:\d{4}(?:-\d{2}(?:-\d{2})?)?|\d{6}|\d{8}|\d{3}|v\d+(?:[.:-]\d+)*|latest|preview(?:-(?:\d{2}-\d{2}|\d{2}-\d{4}))?|exp-(?:\d{4}-\d{2}-\d{2}|\d{2}-\d{2}|\d{2}-\d{4}|\d{8}|\d{4})|thinking|low|medium|high|xhigh|minimal|max|none)|:(?:\d+|thinking|beta)|@[\w.-]+)*$/i;

function isAllowedSuffix(key: string, suffix: string): boolean {
  const rest = key.startsWith('claude-') ? suffix.replace(/^-0(?=$|[-:@])/, '') : suffix;
  return _ALLOWED_SUFFIX_RE.test(rest);
}

/** Short-name aliases → canonical model keys. */
const _ALIAS: Record<string, string> = {
  // Stays on 4.5: Claude Code's own `haiku` alias can still mean 4.5, which costs 10x
  // what 5.5 does, so a logged "haiku" is priced at the higher rate.
  haiku: 'claude-haiku-4-5-20251001',
  sonnet: DEFAULT_CLAUDE_MODEL,
  opus: LATEST_FLOOR.claude.opus,
  fable: 'claude-fable-5-1',
};

function canonicalModelKey(modelId: string): string {
  const stripped = (modelId || '')
    .replace(/@.*$/, '')
    .replace(/\[1m\]$/i, '')
    .replace(/-\d{8}$/, '');
  const normalized = /(?:^|[/.])claude-/i.test(stripped)
    ? stripped.replace(/(claude-(?:[a-z]+-)?)(\d+)\.(\d+)/gi, '$1$2-$3')
    : stripped;
  return _ALIAS[normalized] ?? normalized;
}

/**
 * Canonical default model IDs — single source of truth for code that needs
 * to reference a specific tier without hard-coding a string literal.
 *
 * Consumers should import these instead of writing raw model-id strings so
 * that a model upgrade only requires editing this one object.
 */
export const MODEL_DEFAULTS = {
  /** Fast/cheap routing model (Tier 2). */
  haiku: 'claude-haiku-5-5',
  /** Balanced capability model (Tier 3 default). */
  sonnet: _ALIAS.sonnet as string,
  /** Most capable model (Tier 3 high). */
  opus: _ALIAS.opus as string,
} as const;

function resolvePriceAt(row: ModelPrice, at?: Date | string | number | null): ModelPrice {
  if (!row.next) return row;
  let ms =
    at === undefined || at === null || at === ''
      ? Date.now()
      : at instanceof Date
        ? at.getTime()
        : typeof at === 'number'
          ? at
          : Date.parse(String(at));
  if (!Number.isFinite(ms)) ms = Date.now();
  const fromMs = Date.parse(
    row.next.from.includes('T') ? row.next.from : `${row.next.from}T00:00:00Z`,
  );
  if (Number.isFinite(fromMs) && ms >= fromMs) {
    return { in: row.next.in, out: row.next.out, cw: row.next.cw, cr: row.next.cr };
  }
  return row;
}

/**
 * The pricing entry for exactly this model (a date suffix, trailing [1m], or
 * @version aside), or `null`. No prefix or substring match: `gpt-5.5` is not
 * priced as `gpt-5`. For runtimes that report a cost from it, where a wrong
 * price is worse than an unknown one (a USD budget would trip late).
 */
export function getExactModelPrice(
  modelId: string,
  at?: Date | string | number | null,
): ModelPrice | null {
  const key = canonicalModelKey(modelId);
  const row = MODEL_PRICING[key];
  return row ? resolvePriceAt(row, at) : null;
}

/**
 * Resolve a raw model string (may include date suffix, trailing [1m], or
 * @version) to its pricing entry at `at` (defaults to now). Longest matching
 * key wins. Returns `null` when the model is unknown.
 */
export function getModelPrice(
  modelId: string,
  at?: Date | string | number | null,
): ModelPrice | null {
  const key = canonicalModelKey(modelId);
  if (MODEL_PRICING[key]) return resolvePriceAt(MODEL_PRICING[key], at);
  // Longest-key-first prefix, then provider-prefixed fallback — only when the
  // trailing suffix is a date, version, or effort tag.
  for (const k of _SORTED_KEYS) {
    if (key.startsWith(k) && isAllowedSuffix(k, key.slice(k.length))) {
      return resolvePriceAt(MODEL_PRICING[k], at);
    }
  }
  for (const k of _SORTED_KEYS) {
    const idx = key.indexOf(k);
    if (
      idx > 0 &&
      (key[idx - 1] === '/' || key[idx - 1] === '.') &&
      isAllowedSuffix(k, key.slice(idx + k.length))
    ) {
      return resolvePriceAt(MODEL_PRICING[k], at);
    }
  }
  return null;
}
