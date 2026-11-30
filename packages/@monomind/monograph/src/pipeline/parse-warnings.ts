/**
 * What a parser warning costs the graph. A recovered syntax error or a source
 * file over the size limit is routine and concerns that file's detail. Every
 * other one — a grammar or language that failed to load, a source file that
 * could not be read or parsed — means source the graph should describe is
 * missing from it.
 */
const ROUTINE = ['tree-sitter reported parse errors (recovered)', 'skipped (too large)'];

/** The warnings that leave source out of the graph. */
export const missingSourceWarnings = (warnings: string[]): string[] =>
  warnings.filter((warning) => !ROUTINE.some((ending) => warning.endsWith(ending)));
