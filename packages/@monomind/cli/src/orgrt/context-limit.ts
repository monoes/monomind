// packages/@monomind/cli/src/orgrt/context-limit.ts
/** Recognizes provider context-window-overflow error messages so roles start
 *  fresh sessions and coordinators trigger a bounded org restart. */
export const CONTEXT_LIMIT_RE =
  /context[- ]?(window|length|size|limit)|maximum context|exceeds?.{0,12}(context|token)|too many tokens|prompt is too long/i;
