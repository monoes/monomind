/**
 * Many handlers report a failure as `{ error }` alone. This marks such a result
 * `success: false` at the call boundary (callMCPTool), so it does not reach a
 * caller looking like an answer.
 *
 * Left alone: a result that states `success` itself (partial results), an
 * MCP-shaped `content` result (it sets `isError`), a status report that says
 * `available`, and an `error` that is not a message or `true` (counts, null).
 */
export function asFailure<T>(result: T): T {
  if (result === null || typeof result !== 'object' || Array.isArray(result)) return result;
  const r = result as Record<string, unknown>;
  const failed = r.error === true || (typeof r.error === 'string' && r.error !== '');
  if (!failed || r.success !== undefined || r.content !== undefined) return result;
  if (typeof r.available === 'boolean') return result;
  return { ...r, success: false } as T;
}

/** True for a plain result that reports its own failure. */
export function isFailedResult(result: unknown): boolean {
  const r = result as { isError?: unknown; success?: unknown; error?: unknown } | null;
  return !!r?.isError || (r?.success === false && !!r.error);
}
