import { describe, expect, it } from 'vitest';
import { estimateRatePer1M } from '../commands/org-run-preview.js';
import { DEFAULT_CLAUDE_MODEL } from '../orgrt/vercel-providers.js';
import { getModelPrice, MODEL_DEFAULTS, MODEL_PRICING } from '../pricing/model-pricing.js';

describe('model-pricing short-name aliases point at the current Claude models', () => {
  it('MODEL_DEFAULTS resolve to the current family (sonnet = DEFAULT_CLAUDE_MODEL)', () => {
    expect(MODEL_DEFAULTS.sonnet).toBe(DEFAULT_CLAUDE_MODEL);
    expect(MODEL_DEFAULTS.opus).toBe('claude-opus-5');
    expect(MODEL_DEFAULTS.haiku).toBe('claude-haiku-5-5');
  });

  it('aliases price as their current model', () => {
    expect(getModelPrice('sonnet')).toBe(MODEL_PRICING['claude-sonnet-5']);
    expect(getModelPrice('opus')).toBe(MODEL_PRICING['claude-opus-5']);
    expect(getModelPrice('haiku')).toBe(MODEL_PRICING['claude-haiku-4-5']);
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

  it('prices the gemini-3.8-flash effort ids from the one base row', () => {
    const row = { in: 0.75e-6, out: 3.75e-6, cw: 0.75e-6, cr: 0.075e-6 };
    expect(MODEL_PRICING['gemini-3.8-flash']).toEqual(row);
    expect(getModelPrice('gemini-3.8-flash-high')).toBe(MODEL_PRICING['gemini-3.8-flash']);
    expect(getModelPrice('gemini-3.8-flash-low')).toBe(MODEL_PRICING['gemini-3.8-flash']);
  });

  it('the org run cost estimate prices effort ids by prefix and keeps overrides first', () => {
    expect(estimateRatePer1M('gemini-3.8-flash-high')).toBeCloseTo(3.75);
    expect(estimateRatePer1M('gemini-3.8-flash-low')).toBeCloseTo(3.75);
    expect(estimateRatePer1M('gemini-3.6-flash-high')).toBe(1);
    expect(estimateRatePer1M('gemini-3.8-flash-high', { 'gemini-3.8-flash-high': 9 })).toBe(9);
    expect(estimateRatePer1M('no-such-model')).toBe(10);
  });
});
