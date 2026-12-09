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
import { DEFAULT_CLAUDE_MODEL } from '../latest-models.js';

export interface ModelPrice {
  in: number;
  out: number;
  cw: number;
  cr: number;
}

/**
 * Canonical pricing map — union of all models across every pricing table in
 * this repo (this file, src/ui/collector.mjs, src/ui/server.mjs, and
 * .claude/helpers/token-tracker.cjs). Those four are plain JS/CJS that
 * cannot `import` this `.ts` module directly, so they carry their own
 * hand-synced copies of this table; `tests/*-pricing-parity.test.ts` (or
 * the equivalent per-package test) asserts they all cover the same model
 * *set* so a newly added model here doesn't quietly stay unpriced in the
 * others.
 */
export const MODEL_PRICING: Record<string, ModelPrice> = {
  // ── Opus ────────────────────────────────────────────────────────────────────
  'claude-fable-5-1': { in: 10e-6, out: 50e-6, cw: 12.5e-6, cr: 0.25e-6 },
  'claude-opus-5': { in: 5e-6, out: 25e-6, cw: 6.25e-6, cr: 0.5e-6 },
  'claude-opus-4-7': { in: 5e-6, out: 25e-6, cw: 6.25e-6, cr: 0.5e-6 },
  'claude-opus-4-6': { in: 5e-6, out: 25e-6, cw: 6.25e-6, cr: 0.5e-6 },
  'claude-opus-4-5': { in: 5e-6, out: 25e-6, cw: 6.25e-6, cr: 0.5e-6 },
  'claude-opus-4-1': { in: 15e-6, out: 75e-6, cw: 18.75e-6, cr: 1.5e-6 },
  'claude-opus-4': { in: 15e-6, out: 75e-6, cw: 18.75e-6, cr: 1.5e-6 },
  // ── Sonnet ──────────────────────────────────────────────────────────────────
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
  'gpt-5': { in: 2.5e-6, out: 10e-6, cw: 2.5e-6, cr: 1.25e-6 },
  'gpt-4o': { in: 2.5e-6, out: 10e-6, cw: 2.5e-6, cr: 1.25e-6 },
  'gpt-4o-mini': { in: 0.15e-6, out: 0.6e-6, cw: 0.15e-6, cr: 0.075e-6 },
  // ── Google ──────────────────────────────────────────────────────────────────
  'gemini-2.5-pro': { in: 1.25e-6, out: 10e-6, cw: 1.25e-6, cr: 0.315e-6 },
  // Also prices the -high/-low effort ids by prefix. Rises to $1.50 / $7.50 (cache read $0.15) per 1M on 2027-01-01.
  'gemini-3.8-flash': { in: 0.75e-6, out: 3.75e-6, cw: 0.75e-6, cr: 0.075e-6 },
};

/** Short-name aliases → canonical model keys. */
const _ALIAS: Record<string, string> = {
  // Stays on 4.5: Claude Code's own `haiku` alias can still mean 4.5, which costs 10x
  // what 5.5 does, so a logged "haiku" is priced at the higher rate.
  haiku: 'claude-haiku-4-5-20251001',
  sonnet: DEFAULT_CLAUDE_MODEL,
  opus: 'claude-opus-5',
  fable: 'claude-fable-5-1',
};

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

/**
 * The pricing entry for exactly this model (a date suffix or @version aside),
 * or `null`. No prefix or substring match: `gpt-5.5` is not priced as `gpt-5`.
 * For runtimes that report a cost from it, where a wrong price is worse than
 * an unknown one (a USD budget would trip late).
 */
export function getExactModelPrice(modelId: string): ModelPrice | null {
  let key = (modelId || '').replace(/@.*$/, '').replace(/-\d{8}$/, '');
  key = _ALIAS[key] ?? key;
  return MODEL_PRICING[key] ?? null;
}

/**
 * Resolve a raw model string (may include date suffix or @version) to its
 * pricing entry.  Returns `null` when the model is unknown.
 */
export function getModelPrice(modelId: string): ModelPrice | null {
  let key = (modelId || '').replace(/@.*$/, '').replace(/-\d{8}$/, '');
  key = _ALIAS[key] ?? key;
  if (MODEL_PRICING[key]) return MODEL_PRICING[key];
  // Prefix / substring fallback for versioned model strings
  for (const k of Object.keys(MODEL_PRICING)) {
    if (key.startsWith(k) || key.includes(k)) return MODEL_PRICING[k];
  }
  return null;
}
