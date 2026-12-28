// ── The parts of a monograph_brief answer ────────────────────────────────────

import type { MonographBrief, SymbolRef } from '@monoes/monograph';
import type { Part } from './brief-budget.js';
import { tierCounts, tierOf } from './test-lines.js';

type Entry = MonographBrief['entryPoints'][number];
type Impact = NonNullable<MonographBrief['impact']>;

/** The longest task text repeated in a budgeted answer. */
const MAX_BUDGETED_TITLE = 200;
const SHOWN_TESTS = 8;

/** Why callers of the blast radius may be missing; nothing when none are expected. */
const incomplete = (impact: Impact): string => {
  if (!impact.possiblyIncomplete) return '';
  const why = impact.overrides?.length
    ? `overrides ${impact.overrides[0]}`
    : impact.mentionedTests?.length
      ? 'tests only mention it'
      : 'imports with no call traced';
  return `, possibly incomplete (${why})`;
};

const loc = (n: { filePath?: string; startLine?: number }): string =>
  n.filePath ? (n.startLine != null ? `${n.filePath}:${n.startLine}` : n.filePath) : '';

/** The entry point's line, and how it is declared. */
function headLines(entry: Entry, ref: (node: Entry['node']) => SymbolRef): string[] {
  const { node, relevance } = entry;
  const lines = [`  [${node.label}] ${node.name}  ${loc(node)}  (score ${relevance.toFixed(2)})`];
  // A file has no declaration of its own.
  if (node.label === 'File') return lines;
  const { signature, changed } = ref(node);
  if (changed) lines.push('      (signature not shown: file changed since the build)');
  else if (signature) lines.push(`      ${signature}`);
  return lines;
}

function detailLines({ callers, callees, tests }: Entry): string[] {
  const lines: string[] = [];
  if (callers.length) lines.push(`      called by: ${callers.map((n) => n.name).join(', ')}`);
  if (callees.length) lines.push(`      calls: ${callees.map((n) => n.name).join(', ')}`);
  if (tests.length)
    lines.push(
      `      tests: ${tests.slice(0, 3).join(', ')}${tests.length > 3 ? ` (+${tests.length - 3})` : ''}`,
    );
  return lines;
}

/** The blast radius, and the commands that run its tests. */
function impactParts(impact: Impact, commandsFor: (files: string[]) => string[]): Part[] {
  const lines = [
    '',
    `Blast radius of ${impact.name}: risk ${impact.riskLevel} (${impact.riskScore.toFixed(2)}), ${impact.affectedFiles.length} files${incomplete(impact)}`,
  ];
  const total = impact.rankedTests.length;
  const shown = impact.rankedTests.slice(0, SHOWN_TESTS);
  const listed = shown.map((t) => `${t.filePath} [${tierOf(t)}]`).join(', ');
  const left = impact.rankedTests.slice(SHOWN_TESTS);
  const rest =
    left.length > 0
      ? `, … ${left.length} more (${tierCounts(left)}): monograph_impact name=${impact.name} allTests=true`
      : '';
  const mentioned = total === 0 ? (impact.mentionedTests ?? []) : [];
  if (total > 0) {
    lines.push(`  tests to run (${total}: ${tierCounts(impact.rankedTests)}): ${listed}${rest}`);
  } else if (mentioned.length > 0) {
    lines.push(
      '  Tests that mention it (text match, not traced):',
      ...mentioned.map((f) => `    ${f}`),
    );
  } else {
    lines.push('  tests to run: none found by static analysis');
  }
  const omittedDistant = impact.omittedDistantTests ?? 0;
  if (omittedDistant > 0) {
    const noun = omittedDistant === 1 ? 'distant test' : 'distant tests';
    lines.push(
      `  omitted: ${omittedDistant} ${noun} (monograph_impact name=${impact.name} includeDistant=true)`,
    );
  }
  const radius: Part = { lines, rank: 2 };
  if (total === 0) return [radius];
  const commands = commandsFor(shown.map((t) => t.filePath)).map((c) => `  run: ${c}`);
  return [radius, { lines: commands, rank: 5, under: radius }];
}

const NOTHING_RELEVANT =
  'No relevant match: nothing in the graph is about this task (the closest hits shared too few of its words). ' +
  'Rephrase with identifiers or filenames, or this concept may not exist in the code yet.';
const NO_CODE =
  'No code matches. Try identifiers or filenames from the codebase, or monograph_query with scope "docs".';

/**
 * The answer in the order shown, each part ranked for a token budget: entry
 * points, then the blast radius, then who calls what, then docs and commands.
 */
export function briefParts(
  brief: MonographBrief,
  options: {
    ref: (node: Entry['node']) => SymbolRef;
    commandsFor: (files: string[]) => string[];
    budgeted: boolean;
  },
): Part[] {
  const { entryPoints, docs, impact, relevant } = brief;
  const task =
    options.budgeted && brief.task.length > MAX_BUDGETED_TITLE
      ? `${brief.task.slice(0, MAX_BUDGETED_TITLE - 1)}…`
      : brief.task;
  const title = [`Brief for: ${task}`, ''];
  if (!relevant) title.push(NOTHING_RELEVANT);
  else if (entryPoints.length === 0) title.push(NO_CODE);
  else title.push(`Entry points (${entryPoints.length}):`);
  const parts: Part[] = [{ lines: title, rank: 0, required: true }];

  entryPoints.forEach((entry, i) => {
    const order = i / (entryPoints.length + 1);
    const head: Part = { lines: headLines(entry, options.ref), rank: 1 + order, required: i === 0 };
    parts.push(head);
    const details = detailLines(entry);
    if (details.length > 0) parts.push({ lines: details, rank: 3 + order, under: head });
  });

  if (docs.length > 0) {
    const listed = docs.map((d) => `  [${d.label}] ${d.name}  ${loc(d)}`);
    parts.push({ lines: ['', `Docs (${docs.length}):`, ...listed], rank: 4 });
  }
  if (impact) parts.push(...impactParts(impact, options.commandsFor));
  return parts;
}
