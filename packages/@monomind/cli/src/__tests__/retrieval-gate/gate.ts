/**
 * The shape of a gate case and how its verdict is judged (#893).
 *
 * A case states the behaviour that SHOULD hold. A case that does not hold yet
 * names the open issue in `knownFailure`: it still runs, and it fails the suite
 * as soon as the behaviour holds, so the fix has to remove the mark. Setup
 * assertions (`expect` inside `run`) fail the suite either way, so a known
 * failure cannot pass because its fixture broke.
 *
 * `MONOMIND_RETRIEVAL_GATE_STRICT=1` ignores the marks: every case must hold.
 */

import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { type GateStore, REAL_MODEL, withStore } from './store.js';

export type KnownIssue = 895 | 896 | 905;

export interface Verdict {
  /** Whether the wanted behaviour holds. */
  holds: boolean;
  /** What was seen, for the report and the failure message. */
  observed: string;
}

export interface GateCase {
  id: string;
  /** The behaviour that should hold. */
  wants: string;
  /** The open issue that makes this case fail today. */
  knownFailure?: KnownIssue;
  /** For a case that seeds a large store. Default 180 s. */
  timeoutMs?: number;
  run(store: GateStore): Promise<Verdict>;
}

export const STRICT = process.env.MONOMIND_RETRIEVAL_GATE_STRICT === '1';

/** Where JSON reports go, when asked for (the nightly run keeps them). */
export function writeReport(name: string, data: unknown): void {
  const dir = process.env.MONOMIND_RETRIEVAL_GATE_OUT;
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${name}.json`), `${JSON.stringify(data, null, 2)}\n`);
}

/** A table in the CI job summary and on the console. */
export function publish(title: string, lines: string[]): void {
  const text = [`## ${title}`, '', ...lines, ''].join('\n');
  process.stdout.write(`\n${text}\n`);
  const summary = process.env.GITHUB_STEP_SUMMARY;
  if (summary) appendFileSync(summary, `${text}\n`);
}

export function runCases(title: string, cases: GateCase[]): void {
  const rows: Array<Record<string, unknown> & { line: string }> = [];

  describe(title, () => {
    afterAll(() => {
      const embedder = REAL_MODEL ? 'real model' : 'fake embedder';
      publish(`Retrieval gate cases (${embedder}${STRICT ? ', strict' : ''})`, [
        '| case | issue | verdict | observed |',
        '|---|---|---|---|',
        ...rows.map((r) => r.line),
      ]);
      writeReport(
        'cases',
        rows.map(({ line, ...row }) => row),
      );
    });

    for (const c of cases) {
      const mark = c.knownFailure ? ` [fails until #${c.knownFailure}]` : '';
      it(`${c.id}: ${c.wants}${mark}`, { timeout: c.timeoutMs ?? 180_000 }, async () => {
        const verdict = await withStore((store) => c.run(store));
        const status = verdict.holds ? 'holds' : c.knownFailure ? 'known failure' : 'REGRESSION';
        const observed = verdict.observed.replace(/\s+/g, ' ').replaceAll('|', '/').slice(0, 220);
        rows.push({
          id: c.id,
          knownFailure: c.knownFailure ?? null,
          holds: verdict.holds,
          observed: verdict.observed,
          line: `| ${c.id} | ${c.knownFailure ? `#${c.knownFailure}` : ''} | ${status} | ${observed} |`,
        });
        if (c.knownFailure && !STRICT) {
          expect(
            verdict.holds,
            `${c.id} holds now (${verdict.observed}). Remove knownFailure: ${c.knownFailure} ` +
              'from the case so it is gated from here on.',
          ).toBe(false);
        } else {
          expect(verdict.holds, `${c.id} does not hold: ${verdict.observed}`).toBe(true);
        }
      });
    }
  });
}
