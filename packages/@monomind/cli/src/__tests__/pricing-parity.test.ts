/**
 * #124: four pricing tables (model-pricing.ts, ui/collector.mjs,
 * ui/server.mjs, .claude/helpers/token-tracker.cjs) previously hand-copied
 * the same model->price data and had already diverged on model coverage.
 * They can't literally share one JS module (plain .mjs/.cjs consumers can't
 * import a .ts source without a build step), so this test is the drift
 * guard: it extracts each table's model *key set* straight from source text
 * and asserts they all agree, the same way tests/repo/claude-tree-parity.test.ts
 * guards the two .claude trees.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { MODEL_PRICING } from '../pricing/model-pricing.js';

const REPO_ROOT = join(__dirname, '..', '..', '..', '..', '..');

interface RawPriceRow {
  in: number;
  out: number;
  cw: number;
  cr: number;
  fast?: number;
  next?: { from: string; in: number; out: number; cw: number; cr: number };
}

/** Extract and evaluate a `{ 'model-key': { ... } }` pricing literal from source text. */
function extractPricingTable(
  source: string,
  tableStartMarker: RegExp,
): Record<string, RawPriceRow> {
  const startIdx = source.search(tableStartMarker);
  if (startIdx === -1) throw new Error(`table start marker not found: ${tableStartMarker}`);
  const braceIdx = source.indexOf('{', startIdx);
  const closeIdx = source.indexOf('\n};', braceIdx);
  if (braceIdx === -1 || closeIdx === -1) {
    throw new Error(`table end marker not found for: ${tableStartMarker}`);
  }
  const literal = source.slice(braceIdx, closeIdx + 2);
  return vm.runInNewContext(`(${literal})`) as Record<string, RawPriceRow>;
}

function stripFast(table: Record<string, RawPriceRow>): Record<string, Omit<RawPriceRow, 'fast'>> {
  return Object.fromEntries(
    Object.entries(table).map(([k, v]) => {
      const { fast: _fast, ...rest } = v;
      return [k, rest];
    }),
  );
}

describe('#124: pricing table parity across the 4 duplicated sources', () => {
  const canonicalKeys = new Set(Object.keys(MODEL_PRICING));

  it('sanity: the canonical table itself is non-trivial', () => {
    expect(canonicalKeys.size).toBeGreaterThan(10);
  });

  it('ui/collector.mjs matches model-pricing.ts on keys and values', () => {
    const source = readFileSync(
      join(REPO_ROOT, 'packages/@monomind/cli/src/ui/collector.mjs'),
      'utf-8',
    );
    const table = extractPricingTable(source, /const _TOK_PRICES = \{/);
    expect(Object.keys(table).sort()).toEqual([...canonicalKeys].sort());
    expect(table).toEqual(MODEL_PRICING);
  });

  it('ui/server-pricing.mjs matches model-pricing.ts on keys and values', () => {
    const source = readFileSync(
      join(REPO_ROOT, 'packages/@monomind/cli/src/ui/server-pricing.mjs'),
      'utf-8',
    );
    const table = extractPricingTable(source, /const _SJ_PRICING = \{/);
    expect(Object.keys(table).sort()).toEqual([...canonicalKeys].sort());
    expect(table).toEqual(MODEL_PRICING);
  });

  it('.claude/helpers/token-tracker.cjs matches model-pricing.ts on keys and values and has numeric fast on every row', () => {
    const source = readFileSync(join(REPO_ROOT, '.claude/helpers/token-tracker.cjs'), 'utf-8');
    const table = extractPricingTable(source, /const FALLBACK_PRICING = \{/);
    expect(Object.keys(table).sort()).toEqual([...canonicalKeys].sort());
    for (const [id, row] of Object.entries(table)) {
      expect(typeof row.fast, `${id}.fast`).toBe('number');
      expect(Number.isFinite(row.fast), `${id}.fast finite`).toBe(true);
    }
    expect(stripFast(table)).toEqual(MODEL_PRICING);
  });

  it("org run's cost-estimate rate table derives from model-pricing.ts (ORG-14)", () => {
    // org run (org-run-preview.ts's printCostEstimate) no longer hand-copies a rate table — it imports MODEL_PRICING and
    // derives a per-1M blended rate from each model's output price. This test
    // guards against a future regression back to a hardcoded literal copy.
    const source = readFileSync(
      join(REPO_ROOT, 'packages/@monomind/cli/src/commands/org-run-preview.ts'),
      'utf-8',
    );
    expect(source).toMatch(
      /import\s*\{\s*getModelPrice,\s*MODEL_PRICING\s*\}\s*from\s*'\.\.\/pricing\/model-pricing\.js'/,
    );
    expect(source).toMatch(/DERIVED_RATE_PER_1M[\s\S]{0,200}Object\.entries\(MODEL_PRICING\)/);
  });

  it('the packaged and .gemini copies of token-tracker.cjs are byte-identical to the root copy', () => {
    const root = readFileSync(join(REPO_ROOT, '.claude/helpers/token-tracker.cjs'), 'utf-8');
    const pkg = readFileSync(
      join(REPO_ROOT, 'packages/@monomind/cli/.claude/helpers/token-tracker.cjs'),
      'utf-8',
    );
    const gemini = readFileSync(join(REPO_ROOT, '.gemini/helpers/token-tracker.cjs'), 'utf-8');
    expect(pkg).toBe(root);
    expect(gemini).toBe(root);
  });
});
