// ── What a monograph_brief answer keeps within a token budget (#890) ─────────

/** A part of the answer that is shown whole or not at all. */
export interface Part {
  lines: string[];
  /** Lower is kept first. */
  rank: number;
  /** Shown however small the budget. */
  required?: boolean;
  /** The part this one belongs under: left out with it. */
  under?: Part;
}

/** About four characters make a token, as elsewhere in monograph. */
const CHARS_PER_TOKEN = 4;

const sizeOf = (part: Part): number => part.lines.reduce((sum, line) => sum + line.length + 1, 0);

/**
 * `parts` (in the order shown) as text of at most about `tokenBudget` tokens,
 * with a note counting what was left out. Required parts stay even when they
 * alone exceed it. No budget, or none above zero, shows everything.
 */
export function fitToBudget(parts: readonly Part[], tokenBudget?: number): string {
  const all = (shown: readonly Part[]) => shown.flatMap((p) => p.lines);
  const full = all(parts).join('\n');
  if (!tokenBudget || tokenBudget <= 0 || full.length <= tokenBudget * CHARS_PER_TOKEN) return full;

  const note = (left: number) => `(${left} parts left out to fit tokenBudget=${tokenBudget})`;
  const room = tokenBudget * CHARS_PER_TOKEN - note(parts.length).length;
  const kept = new Set<Part>();
  let used = 0;
  for (const part of [...parts].sort((a, b) => a.rank - b.rank)) {
    if (part.under && !kept.has(part.under)) continue;
    if (!part.required && used + sizeOf(part) > room) continue;
    kept.add(part);
    used += sizeOf(part);
  }
  const shown = parts.filter((p) => kept.has(p));
  return [...all(shown), note(parts.length - shown.length)].join('\n');
}
