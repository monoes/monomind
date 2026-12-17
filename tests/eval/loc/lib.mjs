// Pure helpers of the paid localisation eval (#892): issue-text redaction,
// the answer contract, Acc@k scoring, `claude -p` stream-json parsing, the
// per-arm command line and paired statistics. No I/O, no spawning;
// unit-tested in lib.test.ts.

/** Source files a fix changed that count as gold (no tests, docs, generated trees). */
export function isGoldPath(p) {
  return (
    /\.(ts|tsx|js|mjs|cjs|go|py|rs)$/.test(p) &&
    !/(^|\/)(tests?|__tests__|__mocks__|spec|fixtures?|__fixtures__)\//.test(p) &&
    !/\.(test|spec)\.[cm]?[jt]sx?$/.test(p) &&
    !/(^|\/)dist\//.test(p) &&
    !/^(\.claude|\.agents|\.gemini|\.kimi-code|doc|docs|scripts|examples)\//.test(p) &&
    !/^packages\/@monomind\/cli\/(\.claude|\.agents|\.gemini|\.kimi-code)\//.test(p)
  );
}

const CODE_EXT = '(?:[cm]?[jt]sx?|go|py|rs)';

/**
 * Remove what would hand the answer over: links, repository paths, code file
 * names, line references, the gold files' stems and the changed symbols.
 * Returns the text and what was removed (for the hand check).
 */
export function redact(text, { goldFiles = [], symbols = [] } = {}) {
  const removed = new Set();
  const sub = (s, re, by) =>
    s.replace(re, (m) => {
      removed.add(m);
      return by;
    });
  let out = String(text);
  out = sub(out, /https?:\/\/\S+/g, '[link]');
  // A path: segments joined by '/'. Prose pairs ("and/or", "JS/TS") and package
  // names ("@scope/pkg") stay; a path has two slashes, a file extension, a
  // :line suffix, or starts with ./ ../ ~/ or /.
  out = out.replace(/(?<![\w/])(?:[\w@.~-]+\/)+[\w@.~-]*(?::\d+(?:-\d+)?)?/g, (m) => {
    const isPath =
      (m.match(/\//g) ?? []).length >= 2 ||
      /\.\w{1,5}(?::\d+(?:-\d+)?)?$/.test(m) ||
      /:\d+(?:-\d+)?$/.test(m) ||
      /^(?:\.{1,2}\/|~\/|\/)/.test(m);
    if (!isPath) return m;
    removed.add(m);
    return '[path]';
  });
  out = sub(
    out,
    new RegExp(
      `\\b(?!node\\.js\\b)[\\w-]+(?:\\.[\\w-]+)*\\.${CODE_EXT}\\b(?::\\d+(?:-\\d+)?)?`,
      'gi',
    ),
    '[file]',
  );
  out = sub(out, /\b(?:lines?|L)\s?\d+(?:\s?[-–]\s?\d+)?\b/g, '[line]');
  // A gold file's stem only when it cannot be a plain word ("org-control", not "session").
  const stems = goldFiles
    .map((f) =>
      f
        .split('/')
        .pop()
        .replace(/\.[^.]+$/, ''),
    )
    .filter((s) => /[-_]|[a-z][A-Z]/.test(s));
  for (const stem of new Set(stems)) {
    const esc = stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = sub(out, new RegExp(`(?<![\\w-])${esc}(?![\\w-])`, 'g'), '[file]');
  }
  // A changed symbol only when it cannot be a plain word (camelCase, snake_case, PascalCase).
  const isIdent = (s) =>
    /^[A-Za-z_$][\w$]{3,}$/.test(s) && /_|[a-z][A-Z]|^[A-Z][a-z]+[A-Z]/.test(s);
  for (const sym of new Set(symbols.filter(isIdent))) {
    out = sub(
      out,
      new RegExp(`(?<![\\w$])${sym.replace(/\$/g, '\\$')}(?![\\w$])`, 'g'),
      '[symbol]',
    );
  }
  return { text: out, removed: [...removed] };
}

/**
 * What of the answer is still in an already redacted prompt: gold file base
 * names and stems, and changed symbol names (plain words included, which
 * redact() leaves alone). A hand-check list, not a verdict: a short common
 * word that names a symbol shows up here and may be fine.
 */
export function leakReport(text, { goldFiles = [], symbols = [] } = {}) {
  const has = (word) =>
    new RegExp(`(?<![\\w$-])${word.replace(/[.*+?^${}()|[\]\\$]/g, '\\$&')}(?![\\w$-])`, 'i').test(
      text,
    );
  const files = new Set();
  for (const f of goldFiles) {
    const base = f.split('/').pop();
    const stem = base.replace(/\.[^.]+$/, '');
    if (has(base) || (stem.length >= 5 && has(stem))) files.add(f);
  }
  const syms = [...new Set(symbols.filter((n) => n.length >= 4 && has(n)))];
  return { files: [...files], symbols: syms };
}

/** The instruction every arm gets after the issue text. */
export const ANSWER_INSTRUCTIONS = [
  'You are localising the code change that resolves the issue above, in the repository in your working directory.',
  'Do not modify any file. Investigate with the tools you have, then end your reply with exactly one line:',
  'ANSWER: {"files": ["<path>", ...], "functions": ["<path>::<name>", ...]}',
  'files: up to 10 repository-relative source file paths that must change, most likely first.',
  'functions: up to 10 functions or methods that must change, most likely first.',
].join('\n');

/** Normalise an answer path: strip quotes, backticks, ./ and the trial directory. */
export function normPath(p, root = '') {
  let s = String(p ?? '')
    .trim()
    .replace(/^[`'"]+|[`'"]+$/g, '')
    .replace(/\\/g, '/');
  if (root) {
    const r = root.replace(/\\/g, '/').replace(/\/+$/, '');
    for (const prefix of [r, r.replace(/^\/private/, '')])
      if (prefix && s.startsWith(`${prefix}/`)) s = s.slice(prefix.length + 1);
  }
  return s.replace(/^\.\//, '').replace(/:\d+(?:-\d+)?$/, '');
}

/** The last `ANSWER: {...}` line of a reply, or null when there is none or it does not parse. */
export function parseAnswer(text, root = '') {
  const lines = String(text ?? '').split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = /ANSWER:\s*(\{.*\})\s*`*\s*$/.exec(lines[i]);
    if (!m) continue;
    try {
      const j = JSON.parse(m[1]);
      const files = (Array.isArray(j.files) ? j.files : []).map((f) => normPath(f, root));
      const functions = (Array.isArray(j.functions) ? j.functions : []).map((f) => {
        const s = String(f);
        const at = s.lastIndexOf('::');
        return at < 0
          ? { file: null, name: s.trim() }
          : { file: normPath(s.slice(0, at), root), name: s.slice(at + 2).trim() };
      });
      return { files: dedupe(files).slice(0, 10), functions: functions.slice(0, 10) };
    } catch {
      return null;
    }
  }
  return null;
}

function dedupe(xs) {
  return [...new Set(xs.filter(Boolean))];
}

/** Bare function name: `Class.method` and `method()` count as `method`. */
const bareName = (n) =>
  String(n ?? '')
    .replace(/\(.*$/, '')
    .split(/[.#]/)
    .pop()
    .trim();

/**
 * Acc@k for one trial: `all` = every gold item in the top k (LocBench's Acc@k),
 * `any` = at least one, `recall` = the share found. Functions match on file and
 * bare name; an answer function without a file matches on the name alone.
 */
export function scoreAnswer(answer, gold, ks = [1, 3, 5, 10]) {
  const out = { parsed: !!answer, file: {}, func: {} };
  const files = answer?.files ?? [];
  const funcs = answer?.functions ?? [];
  for (const k of ks) {
    const top = new Set(files.slice(0, k));
    const hit = gold.files.filter((f) => top.has(f)).length;
    out.file[k] = {
      all: hit === gold.files.length,
      any: hit > 0,
      recall: gold.files.length ? hit / gold.files.length : 0,
    };
    if (gold.functions?.length) {
      const topF = funcs.slice(0, k);
      const found = gold.functions.filter((g) =>
        topF.some((a) => bareName(a.name) === g.name && (a.file === null || a.file === g.file)),
      ).length;
      out.func[k] = {
        all: found === gold.functions.length,
        any: found > 0,
        recall: found / gold.functions.length,
      };
    }
  }
  return out;
}

/**
 * What one `claude -p --output-format stream-json --verbose` run reported:
 * the init event's tools and MCP servers, every tool call by name, hook
 * context that reached the model, the final text, cost and token usage.
 */
export function parseStream(stdout) {
  const out = {
    init: null,
    toolCalls: [],
    toolInputs: [],
    denials: 0,
    hookContexts: 0,
    hintBlocks: 0,
    result: null,
    text: '',
    costUsd: null,
    usage: null,
    numTurns: null,
    isError: null,
  };
  for (const line of String(stdout ?? '').split('\n')) {
    if (!line.trim()) continue;
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    if (e.type === 'system' && e.subtype === 'init') {
      out.init = {
        tools: e.tools ?? [],
        plugins: (e.plugins ?? []).map((x) => x.name ?? String(x)),
        skills: (e.skills ?? []).length,
        mcpServers: (e.mcp_servers ?? []).map((m) => ({ name: m.name, status: m.status })),
        model: e.model ?? null,
      };
    } else if (e.type === 'assistant') {
      for (const c of e.message?.content ?? [])
        if (c.type === 'tool_use') {
          out.toolCalls.push(c.name);
          out.toolInputs.push({ name: c.name, input: c.input ?? {} });
        }
    } else if (e.type === 'result') {
      out.result = e;
      out.text = e.result ?? '';
      out.costUsd = typeof e.total_cost_usd === 'number' ? e.total_cost_usd : null;
      out.usage = e.usage ?? null;
      out.numTurns = e.num_turns ?? null;
      out.isError = !!e.is_error;
      out.denials = e.permission_denials?.length ?? 0;
    }
    // hook output that reached the model: count it wherever the transcript carries it
    const s = line.includes('MONOGRAPH_') ? line : '';
    if (s.includes('[MONOGRAPH_HINT]') && e.type !== 'assistant') out.hookContexts += 1;
    if (s.includes('[MONOGRAPH_CONTEXT]') && e.type !== 'assistant') out.hintBlocks += 1;
  }
  return out;
}

/** Native tool paths that leave the trial directory (a leak check; the harness also denies them). */
export function outsidePaths(inputs, root) {
  const roots = [root, root.replace(/^\/private/, '')];
  return inputs
    .filter((t) => !t.name.startsWith('mcp__'))
    .map((t) => t.input.file_path ?? t.input.path ?? '')
    .filter(
      (p) =>
        /(^|\/)(\.\.|node_modules)(\/|$)/.test(p) ||
        (p.startsWith('/') && !roots.some((r) => p === r || p.startsWith(`${r}/`))),
    );
}

/** Tokens a run consumed: all input (fresh, cache write, cache read) plus output. */
export function totalTokens(usage) {
  if (!usage) return null;
  return (
    (usage.input_tokens ?? 0) +
    (usage.cache_creation_input_tokens ?? 0) +
    (usage.cache_read_input_tokens ?? 0) +
    (usage.output_tokens ?? 0)
  );
}

/** Graph tools are the monomind MCP tools; everything else is native. */
export function toolSummary(names) {
  const graph = names.filter((n) => n.startsWith('mcp__monomind__'));
  const byName = {};
  for (const n of names) byName[n] = (byName[n] ?? 0) + 1;
  return { total: names.length, graph: graph.length, byName };
}

/**
 * argv of one trial's `claude -p` turn. Built-in tools are Read, Grep and Glob
 * only; MCP servers come only from `mcpConfig` (--strict-mcp-config); settings
 * come only from `settingsFile` (hooks) and the project, which the harness
 * stripped of instruction files.
 */
export function claudeArgs({
  model,
  prompt,
  arm,
  mcpConfig,
  settingsFile,
  maxBudgetUsd,
  maxTurns,
}) {
  return [
    '-p',
    prompt,
    '--model',
    model,
    '--output-format',
    'stream-json',
    '--verbose',
    '--include-hook-events',
    '--no-session-persistence',
    '--setting-sources',
    'project',
    '--tools',
    'Read,Grep,Glob',
    // reads inside the working directory need no rule; anything outside is denied
    ...(arm.graph ? ['--allowedTools', 'mcp__monomind'] : []),
    '--effort',
    'medium',
    '--permission-mode',
    'dontAsk',
    '--strict-mcp-config',
    ...(arm.graph ? ['--mcp-config', mcpConfig] : []),
    ...(settingsFile ? ['--settings', settingsFile] : []),
    ...(arm.system ? ['--append-system-prompt', arm.system] : []),
    ...(maxBudgetUsd ? ['--max-budget-usd', maxBudgetUsd.toFixed(2)] : []),
    ...(maxTurns ? ['--max-turns', String(maxTurns)] : []),
  ];
}

/** Exact two-sided McNemar test on discordant pairs b (A only) and c (B only). */
export function mcnemar(b, c) {
  const n = b + c;
  if (n === 0) return { b, c, p: 1 };
  const k = Math.min(b, c);
  let tail = 0;
  for (let i = 0; i <= k; i++) tail += binom(n, i) * 0.5 ** n;
  return { b, c, p: Math.min(1, 2 * tail) };
}

function binom(n, k) {
  let r = 1;
  for (let i = 1; i <= k; i++) r = (r * (n - k + i)) / i;
  return r;
}

/** Deterministic PRNG (mulberry32). */
export function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Percentile bootstrap CI of the mean of paired differences (resampling tasks). */
export function bootstrapMeanCI(diffs, { iters = 10000, seed = 892, alpha = 0.05 } = {}) {
  const xs = diffs.filter((d) => Number.isFinite(d));
  if (!xs.length) return { mean: null, lo: null, hi: null, n: 0 };
  const mean = xs.reduce((a, b) => a + b, 0) / xs.length;
  const rand = rng(seed);
  const means = [];
  for (let i = 0; i < iters; i++) {
    let s = 0;
    for (let j = 0; j < xs.length; j++) s += xs[Math.floor(rand() * xs.length)];
    means.push(s / xs.length);
  }
  means.sort((a, b) => a - b);
  const q = (p) => means[Math.min(means.length - 1, Math.floor(p * means.length))];
  return { mean, lo: q(alpha / 2), hi: q(1 - alpha / 2), n: xs.length };
}

/** Wilson score interval for a rate. */
export function wilson(successes, n, z = 1.96) {
  if (n === 0) return { rate: null, lo: null, hi: null };
  const p = successes / n;
  const d = 1 + (z * z) / n;
  const c = p + (z * z) / (2 * n);
  const m = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
  return { rate: p, lo: Math.max(0, (c - m) / d), hi: Math.min(1, (c + m) / d) };
}
