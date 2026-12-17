import type { MonographNode, SymbolCandidate } from '@monoes/monograph';
import type { MCPToolResult } from '../types.js';
import { text } from './shared.js';

/**
 * Human-readable text plus the machine-readable result it was rendered from.
 *
 * The adapters below used to `as any`-cast library results and read fields
 * that did not exist on them (`rn.occurrences`, `rn.references`), so a valid
 * result rendered as "Occurrences: 0". Typing the boundary against the real
 * library types turns that class of drift into a compile error; emitting the
 * structured payload alongside the prose means callers never have to re-parse
 * the prose to recover counts, locations, risk level, or error state.
 */
export function textWithData(readable: string, data: unknown, isError = false): MCPToolResult {
  return {
    content: [
      { type: 'text', text: readable },
      { type: 'text', text: JSON.stringify(data, null, 2) },
    ],
    ...(isError ? { isError: true } : {}),
  };
}

/** Location suffix for a graph node: `file:line`, `file`, or empty. */
export function nodeLocation(node: Pick<MonographNode, 'filePath' | 'startLine'>): string {
  if (!node.filePath) return '';
  return node.startLine != null ? `${node.filePath}:${node.startLine}` : node.filePath;
}

/** `file:line` of a row that may lack either; the file alone, or empty. */
export function declaredAt(filePath: string | null | undefined, line: number | null | undefined) {
  if (!filePath) return '';
  return line ? `${filePath}:${line}` : filePath;
}

export const includeTestsProperty = {
  type: 'boolean',
  description: 'Also list declarations in test files (default: false)',
} as const;

const MAX_LISTED_GUESSES = 5;

/**
 * Calls resolved from the name alone, listed apart from the resolved ones so a
 * guess never reads as a caller (#874). `total` counts any not in `nodes`.
 */
export function guessedLines(
  title: string,
  nodes: Array<Pick<MonographNode, 'name' | 'label' | 'filePath' | 'startLine'>>,
  total = nodes.length,
): string[] {
  if (total === 0) return [];
  const shown = nodes.slice(0, MAX_LISTED_GUESSES);
  return [
    '',
    `${title} (${total}, unverified: matched by name only, not counted above):`,
    ...shown.map((n) => `  [${n.label}] ${n.name}  ${nodeLocation(n)}`),
    ...(total > shown.length ? [`  … ${total - shown.length} more`] : []),
  ];
}

/** One line per definition, addressed by its qualified name and node id. */
function candidateLines(candidates: SymbolCandidate[]): string[] {
  return candidates.map(
    (c) =>
      `  nodeId=${c.id}  [${c.label}] ${c.qualifiedName ?? c.name}  ${c.filePath ?? '(no path)'}${
        c.startLine != null ? `:${c.startLine}` : ''
      }`,
  );
}

/** "No symbol found", naming the argument that excluded the definitions there are. */
export async function notFoundResult(
  db: unknown,
  input: Record<string, unknown>,
): Promise<MCPToolResult> {
  const asked = (input.name || input.nodeId) as string;
  const lines = [`No symbol found: ${asked}`];
  try {
    const { explainNoMatch } = await import('@monoes/monograph');
    const why = explainNoMatch(db as never, input as Parameters<typeof explainNoMatch>[1]);
    if (why) {
      lines.push(why.reason);
      if (why.candidates.length > 0) {
        lines.push(`"${input.name}" is defined at:`, ...candidateLines(why.candidates));
      }
    }
  } catch {
    // The plain answer stands.
  }
  return text(lines.join('\n'));
}

/**
 * A name that matched several definitions: list them (non-test first, as the
 * library ranks them) instead of answering about one. A confident verdict on
 * the wrong definition — say, a test mock with 0 callers — is worse than asking.
 */
export function ambiguityResult(name: string, candidates: SymbolCandidate[]): MCPToolResult {
  // Prose only: the candidates are already listed line by line, a JSON copy repeats them.
  return text(
    [
      `"${name}" matches ${candidates.length} definitions — re-run with nodeId (or filePath) to pick one:`,
      ...candidateLines(candidates),
    ].join('\n'),
  );
}

/**
 * What follows `→` for a route or tool: its handler symbol, or, for a function
 * written in the declaration, that the graph has no symbol for it and traces no
 * calls from inside it (they count towards the function around it).
 */
export function handlerText(h: {
  handlerName: string | null;
  handlerFile: string | null;
  handlerLine: number | null;
  handlerNote: string | null;
  inlineHandler: { startLine: number; endLine: number } | null;
}): string {
  if (h.handlerName) {
    const note = h.handlerNote ? `  [${h.handlerNote}]` : '';
    return ` → ${h.handlerName}  (${declaredAt(h.handlerFile, h.handlerLine)})${note}`;
  }
  if (h.inlineHandler) {
    const { startLine, endLine } = h.inlineHandler;
    return ` → inline function, lines ${startLine}-${endLine}  [its calls are not traced to it]`;
  }
  return '';
}

/** One line on how many handlers the graph linked, so a list of bare declarations is not read as complete. */
export function handlerSummary(
  items: { handlerName: string | null; inlineHandler: unknown }[],
): string {
  const linked = items.filter((i) => i.handlerName).length;
  const inline = items.filter((i) => !i.handlerName && i.inlineHandler).length;
  const missing = items.length - linked - inline;
  const parts = [`${linked} linked`];
  if (inline > 0) parts.push(`${inline} inline (calls inside them not traced)`);
  if (missing > 0) parts.push(`${missing} not found`);
  return `Handlers: ${parts.join(', ')}`;
}
