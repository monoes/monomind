/**
 * Output size budgets of the monograph tools (#873): what each answer costs an
 * agent with default arguments, on a graph large enough to reach the tools'
 * own result caps. A tool fails when it grows past its recorded size plus 10%.
 *
 * `MONOMIND_GRAPH_GATE_UPDATE=1` rewrites monograph-output-budget.json after a
 * deliberate change of an answer's shape.
 */

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { MCPTool } from '../mcp-tools/types.js';

// Keyword search, and the same wording about it, whether or not this machine
// has the embedding model.
vi.mock('../mcp-tools/monograph/semantic.js', () => ({
  getEmbedder: async () => null,
  semanticModelAvailable: async () => false,
  semanticEmbedder: async () => null,
  triggerBackgroundEmbed: () => false,
}));

const BUDGETS = fileURLToPath(new URL('./monograph-output-budget.json', import.meta.url));
const UPDATE = process.env.MONOMIND_GRAPH_GATE_UPDATE === '1';
const HEADROOM = 1.1;

/** The calls an agent makes, with nothing but the required arguments. */
const CALLS: Record<string, Record<string, unknown>> = {
  monograph_query: { query: 'record' },
  monograph_suggest: { task: 'change how a record is formatted' },
  monograph_brief: { task: 'change how a record is formatted' },
  monograph_context: { name: 'formatRecord' },
  monograph_impact: { name: 'formatRecord' },
  monograph_neighbors: { name: 'dispatchRecords' },
  monograph_god_nodes: {},
  monograph_stats: {},
  monograph_dead_code: {},
  monograph_augment: { query: 'record' },
  monograph_get_node: { id: 'formatRecord' },
  monograph_detect_changes: {},
  monograph_api_impact: { routePath: '/record' },
  monograph_route_map: {},
  monograph_health: {},
  monograph_staleness: {},
  monograph_doctor: {},
  // Advanced, but its listing was unbounded too (#882). `id` is set to the largest community.
  monograph_community: {},
};

/** Default tools with no answer to measure: they start or stop background work. */
const NOT_MEASURED = ['monograph_build', 'monograph_watch', 'monograph_watch_stop'];

/** Answers about the index or an absent feature, which name no symbol of the fixture. */
const NAMES_NO_SYMBOL = new Set([
  'monograph_stats',
  'monograph_route_map',
  'monograph_health',
  'monograph_staleness',
  'monograph_doctor',
]);

/** No default answer may cost more, whatever its recorded size (about 25k tokens is a client's cap). */
const MAX_TOKENS = 6_000;
/** #882: `monograph_dead_code` answered with 295,720 characters. */
const MAX_DEAD_CODE_CHARS = 8_000;

/**
 * A hub with 96 callers in 16 files, a dispatcher calling all of them and a
 * test per file: every listing overflows.
 */
function writeRepository(root: string): void {
  const write = (file: string, text: string): void => {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  };
  write(
    'src/hub.ts',
    '/** Format one record for display. */\n' +
      'export function formatRecord(value: string): string {\n  return value.trim();\n}\n',
  );
  const dispatched: { name: string; file: number }[] = [];
  for (let f = 10; f < 26; f++) {
    for (let n = 0; n < 6; n++) dispatched.push({ name: `handleRecord${f}x${n}`, file: f });
    const handlers = Array.from(
      { length: 6 },
      (_, n) =>
        `/** Handle record ${n} of group ${f}. */\n` +
        `export function handleRecord${f}x${n}(value: string): string {\n` +
        '  return formatRecord(value);\n}\n',
    );
    write(`src/group${f}.ts`, `import { formatRecord } from './hub.js';\n\n${handlers.join('\n')}`);
    write(
      `tests/group${f}.test.ts`,
      `import { handleRecord${f}x0 } from '../src/group${f}.js';\n\n` +
        `export function check${f}(): string {\n  return handleRecord${f}x0('a');\n}\n`,
    );
  }
  write(
    'src/dispatch.ts',
    `${dispatched.map((d) => `import { ${d.name} } from './group${d.file}.js';\n`).join('')}\n` +
      'export function dispatchRecords(value: string): string {\n' +
      `${dispatched.map((d) => `  ${d.name}(value);\n`).join('')}  return value;\n}\n\n` +
      // A caller, so the dispatcher is one node and not also an entry-point process.
      "export function runDispatch(): string {\n  return dispatchRecords('a');\n}\n",
  );
  write(
    'src/stale.ts',
    Array.from(
      { length: 120 },
      (_, n) => `export function staleRecord${n}(value: string): string {\n  return value;\n}\n`,
    ).join('\n'),
  );
  write('.gitignore', '.monomind/\n');
}

describe('monograph tool output budgets', () => {
  let root: string;
  let realRoot: string;
  let tools: MCPTool[];
  const measured: Record<string, number> = {};

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'mg-budget-'));
    realRoot = realpathSync(root);
    writeRepository(root);
    const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'ignore' });
    git('init', '-q', '-b', 'main');
    git('add', '-A');
    git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init');
    vi.stubEnv('MONOMIND_CWD', root);
    const { buildAsync } = await import('@monoes/monograph');
    await buildAsync(root, { onProgress: () => {} });
    tools = (await import('../mcp-tools/monograph/index.js')).allMonographTools;
    const { openDb, closeDb } = await import('@monoes/monograph');
    const db = openDb(join(root, '.monomind', 'monograph.db'), { fileMustExist: true });
    const largest = db
      .prepare(
        'SELECT community_id AS id FROM nodes WHERE community_id IS NOT NULL GROUP BY 1 ORDER BY COUNT(*) DESC LIMIT 1',
      )
      .get() as { id: number };
    closeDb(db);
    // Mutated in place: the cases below hold this object.
    Object.assign(CALLS.monograph_community!, { id: largest.id });
    // An uncommitted edit for detect_changes to report.
    const hub = join(root, 'src/hub.ts');
    writeFileSync(hub, readFileSync(hub, 'utf8').replace('value.trim()', 'value.trimEnd()'));
  }, 120_000);

  afterAll(() => {
    vi.unstubAllEnvs();
    if (UPDATE) writeFileSync(BUDGETS, `${JSON.stringify(measured, null, 2)}\n`);
    if (root) rmSync(root, { recursive: true, force: true });
  });

  it('measures every default tool', async () => {
    const { monographTools } = await import('../mcp-tools/monograph/index.js');
    const known = new Set([...Object.keys(CALLS), ...NOT_MEASURED]);
    expect(monographTools.map((t) => t.name).filter((n) => !known.has(n))).toEqual([]);
  });

  for (const [name, input] of Object.entries(CALLS)) {
    it(`${name} stays within its default output budget`, async () => {
      const tool = tools.find((t) => t.name === name);
      if (!tool) throw new Error(`tool not registered: ${name}`);
      const result = (await tool.handler(input, undefined)) as {
        content: { text: string }[];
        isError?: boolean;
      };
      const text = result.content.map((c) => c.text).join('\n');
      // An answer that found nothing would pass any budget.
      expect(result.isError, text).not.toBe(true);
      if (!NAMES_NO_SYMBOL.has(name)) expect(text).toMatch(/record/i);
      // Normalize the temp fixture path so budget checks do not vary by OS/TMPDIR length.
      const normalized = text.replaceAll(realRoot, '/repo').replaceAll(root, '/repo');
      // About four characters make a token.
      const tokens = Math.ceil(normalized.length / 4);
      measured[name] = tokens;
      if (UPDATE) return;
      expect(tokens).toBeLessThanOrEqual(MAX_TOKENS);
      if (name === 'monograph_dead_code') {
        expect(result.content[0]!.text.length).toBeLessThan(MAX_DEAD_CODE_CHARS);
      }
      const budgets = JSON.parse(readFileSync(BUDGETS, 'utf8')) as Record<string, number>;
      expect(budgets[name], `no budget recorded for ${name}`).toBeGreaterThan(0);
      expect(tokens, `${name} answered with ${tokens} tokens:\n${text}`).toBeLessThanOrEqual(
        Math.ceil(budgets[name]! * HEADROOM),
      );
    });
  }
});
