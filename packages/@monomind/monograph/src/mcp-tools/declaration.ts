import { isTestPath } from '../health/hotspot-utils.js';

/** Whether a route or tool declared in `filePath` belongs to test code. */
export function isTestDeclaration(filePath: unknown): boolean {
  // With a leading slash, a `tests/` directory at the repository root counts too.
  return typeof filePath === 'string' && isTestPath(`/${filePath}`);
}

/** Lines of a handler written in place in the declaration, which the graph holds no symbol for. */
export interface InlineHandlerSpan {
  startLine: number;
  endLine: number;
}

/** The inline handler a Route or Tool node's properties record; null when it has none. */
export function inlineHandlerOf(properties: unknown): InlineHandlerSpan | null {
  if (typeof properties !== 'string') return null;
  try {
    const found = (JSON.parse(properties) as { inlineHandler?: Partial<InlineHandlerSpan> | null })
      .inlineHandler;
    return found && typeof found.startLine === 'number' && typeof found.endLine === 'number'
      ? { startLine: found.startLine, endLine: found.endLine }
      : null;
  } catch {
    return null;
  }
}
