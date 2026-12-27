// Pricing per token (mirrors src/pricing/model-pricing.ts)
const _SJ_PRICING = {
  // Fable & Opus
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
  // Sonnet
  'claude-sonnet-5-6': { in: 2e-6, out: 10e-6, cw: 2.5e-6, cr: 0.1e-6 },
  'claude-sonnet-5-5': { in: 2e-6, out: 10e-6, cw: 2.5e-6, cr: 0.1e-6 },
  'claude-sonnet-5': { in: 2e-6, out: 10e-6, cw: 2.5e-6, cr: 0.2e-6 },
  'claude-sonnet-4-6': { in: 3e-6, out: 15e-6, cw: 3.75e-6, cr: 0.3e-6 },
  'claude-sonnet-4-5': { in: 3e-6, out: 15e-6, cw: 3.75e-6, cr: 0.3e-6 },
  'claude-sonnet-4': { in: 3e-6, out: 15e-6, cw: 3.75e-6, cr: 0.3e-6 },
  'claude-3-7-sonnet': { in: 3e-6, out: 15e-6, cw: 3.75e-6, cr: 0.3e-6 },
  'claude-3-5-sonnet': { in: 3e-6, out: 15e-6, cw: 3.75e-6, cr: 0.3e-6 },
  // Haiku
  'claude-haiku-5-5': { in: 0.1e-6, out: 0.5e-6, cw: 0.125e-6, cr: 0.01e-6 }, // base tier (<=100K prompt)
  'claude-haiku-4-5': { in: 1e-6, out: 5e-6, cw: 1.25e-6, cr: 0.1e-6 },
  'claude-haiku-4': { in: 0.8e-6, out: 4e-6, cw: 1e-6, cr: 0.08e-6 },
  'claude-3-5-haiku': { in: 0.8e-6, out: 4e-6, cw: 1e-6, cr: 0.08e-6 },
  // OpenAI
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
  // Google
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

const _SJ_PRICING_KEYS = Object.keys(_SJ_PRICING).sort((a, b) => b.length - a.length);
const _SJ_ALLOWED_SUFFIX_RE =
  /^(?:-(?:\d{4}(?:-\d{2}(?:-\d{2})?)?|\d{6}|\d{8}|\d{3}|v\d+(?:[.:-]\d+)*|latest|preview(?:-(?:\d{2}-\d{2}|\d{2}-\d{4}))?|exp-(?:\d{4}-\d{2}-\d{2}|\d{2}-\d{2}|\d{2}-\d{4}|\d{8}|\d{4})|thinking|low|medium|high|xhigh|minimal|max|none)|:(?:\d+|thinking|beta)|@[\w.-]+)*$/i;

function _sjSuffixAllowed(key, suffix) {
  const rest = key.startsWith('claude-') ? suffix.replace(/^-0(?=$|[-:@])/, '') : suffix;
  return _SJ_ALLOWED_SUFFIX_RE.test(rest);
}

function _sjPriceAt(row, at) {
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

export function _sjGetPricing(model, at) {
  const _ALIAS = {
    haiku: 'claude-haiku-4-5-20251001',
    opus: 'claude-opus-5-6',
    // claude-sonnet-5-6 = DEFAULT_CLAUDE_MODEL (src/latest-models.ts); .mjs can't import TS.
    sonnet: 'claude-sonnet-5-6',
    fable: 'claude-fable-5-1',
  };
  let canonical = (model || '')
    .replace(/@.*$/, '')
    .replace(/\[1m\]$/i, '')
    .replace(/-\d{8}$/, '');
  if (/(?:^|[/.])claude-/i.test(canonical)) {
    canonical = canonical.replace(/(claude-(?:[a-z]+-)?)(\d+)\.(\d+)/gi, '$1$2-$3');
  }
  canonical = _ALIAS[canonical] || canonical;
  if (_SJ_PRICING[canonical]) return _sjPriceAt(_SJ_PRICING[canonical], at);
  // Longest key wins, restricted to date/version/effort/variant suffixes so
  // other model variants (-pro, -mini, -nano, -lite, -flash) stay unpriced.
  for (const k of _SJ_PRICING_KEYS) {
    if (canonical.startsWith(k) && _sjSuffixAllowed(k, canonical.slice(k.length))) {
      return _sjPriceAt(_SJ_PRICING[k], at);
    }
  }
  for (const k of _SJ_PRICING_KEYS) {
    const idx = canonical.indexOf(k);
    if (
      idx > 0 &&
      (canonical[idx - 1] === '/' || canonical[idx - 1] === '.') &&
      _sjSuffixAllowed(k, canonical.slice(idx + k.length))
    ) {
      return _sjPriceAt(_SJ_PRICING[k], at);
    }
  }
  return null;
}

/**
 * True when this model has a pricing row (directly, by alias, or by prefix match).
 * A model with no row cannot be costed — every caller that sums _sjCalcCost() must
 * use this to mark the total as INCOMPLETE rather than presenting the missing
 * contribution as a genuine $0.00. The table above is a hand-maintained snapshot,
 * so newly released models land here routinely.
 */
export function _sjHasPricing(model) {
  return _sjGetPricing(model) !== null;
}

export function _sjCalcCost(model, usage, at) {
  const p = _sjGetPricing(model, at);
  if (!p) return null; // unpriced model — callers must not count it as a genuine $0
  if (!usage) return 0;
  const webSearch = (usage.server_tool_use?.web_search_requests || 0) * 0.01;
  return (
    (usage.input_tokens || 0) * p.in +
    (usage.output_tokens || 0) * p.out +
    (usage.cache_creation_input_tokens || 0) * p.cw +
    (usage.cache_read_input_tokens || 0) * p.cr +
    webSearch
  );
}
