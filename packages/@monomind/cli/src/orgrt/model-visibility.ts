// packages/@monomind/cli/src/orgrt/model-visibility.ts
/** What a turn actually ran on, for `agent exec`'s `result` event (#655, #857). */
import { latestModel, outdatedModelHint, parseModelId } from '../latest-models.js';
import type { AgentMessage } from './agent-runner-types.js';

/** Past this share of the serving model's window, every further call re-reads a
 *  context that is close to full. */
const CONTEXT_WARN_FRACTION = 0.8;

/** Same model, dated or `[1m]` forms included. */
function sameModel(a: string, b: string): boolean {
  const x = parseModelId(a);
  const y = parseModelId(b);
  if (!x || !y) return a === b;
  return x.family === y.family && x.version.join() === y.version.join();
}

/** `served` is what `selected` asked for. Two full ids compare by family and
 *  version (`claude-sonnet-5` is not `claude-sonnet-5-5`); an alias matches the
 *  current ids that contain it. */
function isSelected(served: string, selected: string): boolean {
  if (parseModelId(served) && parseModelId(selected)) return sameModel(served, selected);
  if (outdatedModelHint(served)) return false;
  const s = served.toLowerCase();
  return s.includes(selected) || selected.includes(s);
}

/** The small model Claude Code runs background work on is expected on any turn;
 *  a superseded one is not. */
function isCurrentHelper(model: string, configured: string | undefined): boolean {
  if (outdatedModelHint(model)) return false;
  return [latestModel('claude', 'haiku'), configured].some((h) => !!h && sameModel(model, h));
}

/** #655: what the request actually ran on, beside what was selected. `model_usage`
 *  is per model served (child agents included); `unexpected_models` lists those
 *  that are neither the selected model nor the current helper, so an escalation is
 *  visible, not inferred. */
export function resultVisibility(
  m: AgentMessage,
  selected: string | undefined,
): Record<string, unknown> {
  const used = m.model_usage ? Object.keys(m.model_usage) : [];
  const sel = selected && selected !== 'default' ? selected.toLowerCase() : undefined;
  const unexpected = sel
    ? used.filter((u) => !isSelected(u, sel) && !isCurrentHelper(u, m.helper_model))
    : [];
  const peak = m.peak_context_tokens;
  const window = m.peak_context_window;
  return {
    ...(m.model_usage ? { model_usage: m.model_usage } : {}),
    ...(m.effort ? { effort: m.effort } : {}),
    ...(m.agent_launches ? { agent_launches: m.agent_launches } : {}),
    ...(peak
      ? {
          peak_context_tokens: peak,
          ...(window && peak > window * CONTEXT_WARN_FRACTION ? { context_warning: true } : {}),
        }
      : {}),
    ...(unexpected.length ? { unexpected_models: unexpected } : {}),
  };
}
