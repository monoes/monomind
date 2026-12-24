/**
 * Deprecation notices for MCP tool families scheduled for removal in a later
 * minor release (docs/plans/2026-12-23-strip.md, item 6).
 *
 * Notices only — nothing is deleted or blocked here:
 * - Tool descriptions get a leading `Deprecated: <replacement>. ` prefix so
 *   `tools/list` (when advertised via `--toolsets` or `MONOMIND_MCP_FULL=1`),
 *   `monomind_tool_search`, and `monomind mcp tools` surface the notice.
 *   None of these families are in the default lean or core rosters, so the
 *   default `tools/list` byte budget (12,000 bytes) is unaffected.
 * - Calling a deprecated tool emits a single-line warning to `stderr` once per
 *   tool per process, never touching JSON stdout or MCP JSON-RPC stdout.
 * - `quality_detect_secrets` is explicitly exempt (security-related).
 */

/**
 * Deprecated MCP tool family prefixes mapped to what users should use instead
 * (or "no replacement").
 */
export const DEPRECATED_MCP_FAMILIES: Readonly<Record<string, string>> = {
  claims: 'no replacement (for org tasks use monomind org tasks)',
  browser: 'use the monomind browse CLI instead',
  terminal: 'no replacement (use your host agent shell tool)',
  guidance: 'use pick and monomind_tool_search instead',
  config: 'use the monomind config CLI instead',
  quality: 'no replacement',
  github: 'use the gh CLI instead',
  performance: 'no replacement',
};

/** Security-related tools that stay supported even inside a deprecated family. */
export const DEPRECATED_MCP_EXEMPT: ReadonlySet<string> = new Set(['quality_detect_secrets']);

export interface McpDeprecationNotice {
  family: string;
  replacement: string;
}

/** Return deprecation metadata for `toolName`, or `undefined` if supported. */
export function getMcpDeprecation(toolName: string): McpDeprecationNotice | undefined {
  if (DEPRECATED_MCP_EXEMPT.has(toolName)) return undefined;
  const idx = toolName.indexOf('_');
  const family = idx > 0 ? toolName.slice(0, idx) : toolName;
  const replacement = DEPRECATED_MCP_FAMILIES[family];
  if (!replacement) return undefined;
  return { family, replacement };
}

/** Whether `toolName` belongs to a deprecated MCP family (and is not exempt). */
export function isDeprecatedMcpTool(toolName: string): boolean {
  return getMcpDeprecation(toolName) !== undefined;
}

/** Prefix a deprecated tool's description with `Deprecated: <replacement>. `. */
export function decorateDeprecatedDescription(toolName: string, description: string): string {
  const notice = getMcpDeprecation(toolName);
  if (!notice) return description;
  if (/^Deprecated:/i.test(description)) return description;
  return `Deprecated: ${notice.replacement}. ${description}`;
}

const warnedTools = new Set<string>();

/**
 * Emit a one-line deprecation warning to stderr once per tool name per process.
 * Never writes to stdout so MCP JSON-RPC framing and CLI `--format json` stay valid.
 */
export function warnDeprecatedMcpToolOnce(toolName: string): void {
  const notice = getMcpDeprecation(toolName);
  if (!notice || warnedTools.has(toolName)) return;
  warnedTools.add(toolName);
  console.error(
    `[monomind] Warning: MCP tool '${toolName}' is deprecated and will be removed in a future release (${notice.replacement}).`,
  );
}

/** Clear the per-process warning deduplication set (for tests). */
export function resetDeprecatedMcpWarnings(): void {
  warnedTools.clear();
}
