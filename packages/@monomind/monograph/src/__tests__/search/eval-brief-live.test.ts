import { readFileSync, writeFileSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';
import type { EvalCase } from '../../search/eval.js';

// Held-out before/after for the ranking `monograph_brief` applies to its entry
// points (#890, a1a04f156): the search order against the search order fused
// with a rank of which candidates the other candidates call. Skipped unless
// MONOGRAPH_EVAL_DB points at a built monograph.db of this repository:
//   MONOGRAPH_EVAL_DB=.monomind/monograph.db \
//   MONOGRAPH_EVAL_OUT=/tmp/brief-rank.json  pnpm vitest run eval-brief-live
// (MONOGRAPH_EVAL_MATCH=substring for the looser measure.)
// Keyword search only: with embeddings the ranking is not applied. `natural` is
// the development split the ranking was tuned on, `natural-heldout` the rest.
const dbPath = process.env.MONOGRAPH_EVAL_DB;
const off = { calls: false };

vi.mock('../../mcp-tools/brief-rank.js', async (original) => {
  const actual = await original<typeof import('../../mcp-tools/brief-rank.js')>();
  return {
    ...actual,
    rankByCallers: (...args: Parameters<typeof actual.rankByCallers>) =>
      off.calls ? args[2] : actual.rankByCallers(...args),
  };
});

const ENTRY_POINTS = 5;

/** The measures of `search/eval.ts`: symbol or basename equality (the default),
 *  or with MONOGRAPH_EVAL_MATCH=substring the looser one #682 used. */
function matches(node: { name: string; filePath: string }, wanted: string): boolean {
  const name = node.name.toLowerCase();
  if (process.env.MONOGRAPH_EVAL_MATCH === 'substring')
    return name.includes(wanted) || node.filePath.toLowerCase().includes(wanted);
  const file = basename(node.filePath.toLowerCase());
  return name === wanted || file === wanted || basename(file, extname(file)) === wanted;
}

/** Two-sided exact sign test on the questions the two arms ranked differently. */
function signTestP(wins: number, losses: number): number {
  const n = wins + losses;
  if (n === 0) return 1;
  const choose = (k: number) => {
    let c = 1;
    for (let i = 1; i <= k; i++) c = (c * (n - k + i)) / i;
    return c;
  };
  let tail = 0;
  for (let k = Math.max(wins, losses); k <= n; k++) tail += choose(k);
  return Math.min(1, (2 * tail) / 2 ** n);
}

// reason: needs a built monograph database (MONOGRAPH_EVAL_DB); a report script, not a gate.
describe.skipIf(!dbPath)('brief ranking before and after', () => {
  it('reports recall and MRR of the entry points on the dev and the held-out split', async () => {
    const { getMonographBrief } = await import('../../mcp-tools/brief.js');
    const gold = JSON.parse(readFileSync(join(__dirname, '../../../eval/gold.json'), 'utf8'));
    const cases = (gold as EvalCase[]).filter((c) => c.kind?.startsWith('natural'));
    const db = new Database(dbPath as string, { readonly: true });

    const rankOf = async (c: EvalCase, calls: boolean): Promise<number | null> => {
      off.calls = !calls;
      const brief = await getMonographBrief(db, c.query, { entryPoints: ENTRY_POINTS });
      const wanted = c.expect.map((e) => e.toLowerCase());
      const at = brief.entryPoints.findIndex(({ node }) => wanted.some((w) => matches(node, w)));
      return at < 0 ? null : at + 1;
    };
    const rows = [];
    for (const c of cases)
      rows.push({
        kind: c.kind as string,
        query: c.query,
        before: await rankOf(c, false),
        after: await rankOf(c, true),
      });
    db.close();

    const mrr = (ranks: (number | null)[]) =>
      ranks.reduce<number>((s, r) => s + (r ? 1 / r : 0), 0) / Math.max(1, ranks.length);
    const found = (ranks: (number | null)[]) =>
      ranks.filter((r) => r !== null).length / Math.max(1, ranks.length);
    const summary: Record<string, unknown> = {};
    for (const kind of ['natural', 'natural-heldout']) {
      const part = rows.filter((r) => r.kind === kind);
      const wins = part.filter((r) => (r.after ?? 99) < (r.before ?? 99)).length;
      const losses = part.filter((r) => (r.after ?? 99) > (r.before ?? 99)).length;
      summary[kind] = {
        questions: part.length,
        recallAt5: {
          before: found(part.map((r) => r.before)),
          after: found(part.map((r) => r.after)),
        },
        mrr: { before: mrr(part.map((r) => r.before)), after: mrr(part.map((r) => r.after)) },
        better: wins,
        worse: losses,
        signTestP: signTestP(wins, losses),
      };
    }
    const out = { entryPoints: ENTRY_POINTS, summary, rows };
    if (process.env.MONOGRAPH_EVAL_OUT)
      writeFileSync(process.env.MONOGRAPH_EVAL_OUT, `${JSON.stringify(out, null, 1)}\n`);
    expect(rows.length).toBeGreaterThan(0);
  }, 600_000);
});

describe('sign test', () => {
  it('is two-sided and exact', () => {
    expect(signTestP(0, 0)).toBe(1);
    expect(signTestP(5, 0)).toBeCloseTo(0.0625, 5);
    expect(signTestP(1, 5)).toBeCloseTo(0.21875, 5);
  });
});
