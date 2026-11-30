/**
 * What monograph_build answers: the outcome and a few warnings, not the
 * progress stream (one line per phase start, end and batch).
 */

import type { BuildOptions, BuildResult } from '@monoes/monograph';

export type BuildProgress = Parameters<NonNullable<BuildOptions['onProgress']>>[0];

const MAX_WARNINGS = 5;
const MAX_LINE_CHARS = 200;
/** Phases whose message is about the build as a whole. */
const SUMMARY_PHASES = new Set(['scope', 'scan', 'skip', 'llm-extract']);
const TIMING = /^done in /;

const clipped = (line: string): string =>
  line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS)}…` : line;

function warningLines(
  warnings: string[],
  missingSource: (warnings: string[]) => string[],
): string[] {
  if (warnings.length === 0) return [];
  // Warnings that leave source out of the graph come before the routine ones.
  const missing = missingSource(warnings);
  const left = new Set(missing);
  const ordered = [...missing, ...warnings.filter((w) => !left.has(w))];
  const more = ordered.length - MAX_WARNINGS;
  return [
    `${warnings.length} warning(s):`,
    ...ordered.slice(0, MAX_WARNINGS).map((w) => `  - ${clipped(w)}`),
    ...(more > 0 ? [`  … ${more} more (monograph_health reports parser warnings)`] : []),
  ];
}

export function buildSummary(
  headline: string,
  outcome: BuildResult | undefined,
  progress: BuildProgress[],
  missingSource: (warnings: string[]) => string[],
): string {
  const lines = [headline];
  const warnings: string[] = [];
  for (const { phase, message } of progress) {
    if (!message || TIMING.test(message)) continue;
    if (phase === 'warning') warnings.push(message);
    else if (SUMMARY_PHASES.has(phase)) lines.push(clipped(`[${phase}] ${message}`));
  }
  if (outcome?.status === 'built') {
    const { nodes, edges } = outcome;
    lines.push(
      `Graph: ${nodes.after} nodes, ${edges.after} edges (before: ${nodes.before} nodes, ${edges.before} edges)`,
    );
  }
  return [...lines, ...warningLines(warnings, missingSource)].join('\n');
}
