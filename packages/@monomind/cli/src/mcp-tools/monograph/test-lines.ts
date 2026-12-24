/** How the monograph tools print selected tests and unedited dependents (#889). */

import type { RankedTest, TestCommands, UneditedDependents } from '@monoes/monograph';

/** `direct`, `transitive, 2 hops`, `coverage, stale`: how a test reaches the change. */
export function tierOf(test: RankedTest): string {
  if (test.tier === 'transitive') return `transitive, ${test.hops} hops`;
  return test.stale ? `${test.tier}, stale` : test.tier;
}

export const testLine = (test: RankedTest): string => `  ${test.filePath}  [${tierOf(test)}]`;

/** The tiers, best first. */
const TIERS: RankedTest['tier'][] = [
  'changed',
  'direct',
  'coverage',
  'transitive',
  'import',
  'distant',
];

/** `2 direct, 5 import, 40 distant`: how many of all the tests are in each tier. */
export function tierCounts(tests: RankedTest[]): string {
  const counts = TIERS.map((tier) => [tests.filter((t) => t.tier === tier).length, tier] as const);
  return counts.flatMap(([n, tier]) => (n ? [`${n} ${tier}`] : [])).join(', ');
}

/** The line counting each tier under a list of tests; nothing for a single test. */
export function tierLines(tests: RankedTest[]): string[] {
  if (tests.length < 2) return [];
  const distant = tests.some((t) => t.tier === 'distant')
    ? ' (distant: only a longer import chain or a type reference leads there)'
    : '';
  return [`By tier: ${tierCounts(tests)}${distant}`];
}

/** Note reporting how many distant tests were omitted by default and how to include them. */
export function omittedDistantLines(count: number, how: string): string[] {
  if (count <= 0) return [];
  const noun = count === 1 ? 'distant test' : 'distant tests';
  return [
    `Omitted: ${count} ${noun} (only a longer import chain or a type reference leads there; ${how})`,
  ];
}

/** The commands for the listed tests, under a heading; empty without any. */
export function runLines({ commands, unrunnable }: TestCommands): string[] {
  const lines = commands.length ? ['Run those listed:', ...commands.map((c) => `  ${c}`)] : [];
  if (unrunnable.length > 0) {
    lines.push(`No command: ${unrunnable.length} of them belong to no known test runner.`);
  }
  return lines;
}

const MAX_SYMBOLS = 10;
const MAX_ENTRIES = 6;

/** One block per changed signature: who depends on it and was not edited. */
export function dependentLines(found: UneditedDependents[], offset = 0): string[] {
  if (found.length <= offset) return [];
  const lines = ['', `Unedited dependents of changed signatures (${found.length}):`];
  for (const d of found.slice(offset, offset + MAX_SYMBOLS)) {
    const change = d.change === 'removed' ? 'removed' : 'signature changed';
    lines.push(`  ${d.name}  ${d.filePath}:${d.startLine}  (${change})`);
    const list = (title: string, items: string[]) => {
      if (items.length === 0) return;
      const more = items.length > MAX_ENTRIES ? `, +${items.length - MAX_ENTRIES} more` : '';
      lines.push(
        `    ${title} (${items.length}): ${items.slice(0, MAX_ENTRIES).join(', ')}${more}`,
      );
    };
    list(
      'callers',
      d.callers.map((c) => c.ref),
    );
    list(
      'overrides',
      d.overrides.map((c) => c.ref),
    );
    list('tests', d.tests);
    list('still named in', d.mentions);
  }
  const more = found.length - offset - MAX_SYMBOLS;
  if (more > 0) lines.push(`  … ${more} more symbols (offset=${offset + MAX_SYMBOLS})`);
  return lines;
}
