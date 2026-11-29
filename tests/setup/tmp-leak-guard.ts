/**
 * Fails a test file that leaks temp entries (#leak). isolated-home.setup.ts
 * gives every forked test file its own TMPDIR; whatever is left in it when the
 * file is done is a leak (the run's teardown removes it either way, so the
 * developer's /tmp stays clean, but the leak is still a bug in the test).
 */
import { existsSync, readdirSync } from 'node:fs';

/** Entries a file may leave behind before it fails (a stray lock or two). */
export const TMP_LEAK_LIMIT = 5;

/** Entries the whole run may leave in its temp root before strict mode fails it. */
export const TMP_LITTER_LIMIT = 100;

/** Made by Node, the Claude CLI and its sandbox runtime, not by a test. */
const TOOL_OWNED = /^(node-compile-cache|claude-\d+|srt-mux-.*\.sock)$/;

export function leakedEntries(dir: string): string[] {
  return existsSync(dir)
    ? readdirSync(dir)
        .filter((n) => !TOOL_OWNED.test(n))
        .sort()
    : [];
}

export interface TmpLitter {
  total: number;
  /** [prefix, count], most first; the prefix is the name up to its first `-`. */
  byPrefix: [string, number][];
}

export function tmpLitter(dir: string): TmpLitter {
  const counts = new Map<string, number>();
  const left = leakedEntries(dir);
  for (const n of left) {
    const prefix = n.split('-')[0];
    counts.set(prefix, (counts.get(prefix) ?? 0) + 1);
  }
  const byPrefix = [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  return { total: left.length, byPrefix };
}

/** One line naming the top 5 prefixes, or '' when nothing is left. */
export function formatTmpLitter({ total, byPrefix }: TmpLitter): string {
  if (total === 0) return '';
  const top = byPrefix
    .slice(0, 5)
    .map(([p, c]) => `${p} ${c}`)
    .join(', ');
  return `[tmp litter] tests left ${total} entries in the run's TMPDIR: ${top}${byPrefix.length > 5 ? ', …' : ''}`;
}

/**
 * Reports what the run left in its temp root, only when MONOMIND_TEST_TMP_GUARD is
 * `report` or `strict` (off by default: nothing is read or printed); throws in strict
 * mode past `limit`. It only reads the directory, never removes anything.
 */
export function checkTmpLitter(dir: string, limit = TMP_LITTER_LIMIT): void {
  const mode = process.env.MONOMIND_TEST_TMP_GUARD;
  if (mode !== 'report' && mode !== 'strict') return;
  const litter = tmpLitter(dir);
  const line = formatTmpLitter(litter);
  if (line) process.stderr.write(`${line}\n`);
  if (mode === 'strict' && litter.total > limit)
    throw new Error(
      `test run left ${litter.total} entries in its TMPDIR (limit ${limit}, MONOMIND_TEST_TMP_GUARD=strict)`,
    );
}

/** Throws when `dir` holds more than `limit` entries. */
export function assertNoTmpLeak(dir: string, limit = TMP_LEAK_LIMIT): void {
  const left = leakedEntries(dir);
  if (left.length <= limit) return;
  const shown = left.slice(0, 10).join(', ');
  throw new Error(
    `test file leaked ${left.length} entries into TMPDIR (limit ${limit}): ${shown}${left.length > 10 ? ', …' : ''}. ` +
      'Remove what a test creates (afterEach/afterAll) or keep it under a directory the test removes.',
  );
}
