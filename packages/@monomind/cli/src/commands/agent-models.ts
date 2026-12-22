import { applyClaudePathFlag, claudePathOption } from '../orgrt/claude-selection.js';

/**
 * `monomind agent models --runtime <id> [--json]` (#369, capability
 * `agent-models`) — the runtime's own model list. See orgrt/agent-models.ts.
 */

import { catalogIds, recordCatalog } from '../latest-models.js';
import {
  type FilteredModel,
  listRuntimeModels,
  runtimeBinaryVersion,
} from '../orgrt/agent-models.js';
import { reportClaudeSkip } from '../orgrt/claude-sdk.js';
import { resolveRuntimeAlias } from '../orgrt/runner-registry.js';
import { output } from '../output.js';
import type { Command, CommandContext, CommandResult } from '../types.js';

function formatFilteredNote(filtered: readonly FilteredModel[]): string {
  const blocked = filtered.filter((m) => m.reason === 'blocked');
  const superseded = filtered.filter((m) => m.reason === 'superseded');
  const reasons: string[] = [];
  if (blocked.length) {
    reasons.push(
      `${blocked.length} blocked by model policy: ${blocked.map((m) => m.id).join(', ')}`,
    );
  }
  if (superseded.length) {
    reasons.push(
      `${superseded.length} superseded by newer ${superseded.length === 1 ? 'version' : 'versions'}`,
    );
  }
  const noun = filtered.length === 1 ? 'model' : 'models';
  const hint = superseded.length ? ' Run with --include-superseded to show superseded models.' : '';
  return `Note: ${filtered.length} ${noun} hidden (${reasons.join('; ')}).${hint}`;
}

export const modelsCommand: Command = {
  name: 'models',
  description: "List a runtime's available models (claude, codex, antigravity, opencode)",
  options: [
    claudePathOption,
    { name: 'runtime', description: 'Runtime id (see agent scan)', type: 'string' },
    {
      name: 'include-superseded',
      description: 'Include older superseded model versions (blocked models remain hidden)',
      type: 'boolean',
    },
    { name: 'json', description: 'Emit the protocol JSON shape (§12)', type: 'boolean' },
  ],
  examples: [
    {
      command: 'monomind agent models --runtime claude --json',
      description: "Claude Code's model picker list",
    },
    { command: 'monomind agent models --runtime codex', description: 'Codex models as a table' },
  ],
  action: async (ctx: CommandContext): Promise<CommandResult> => {
    applyClaudePathFlag(ctx.flags);
    const runtime = resolveRuntimeAlias(String(ctx.flags.runtime ?? ctx.args[0] ?? ''));
    if (!runtime) {
      output.printError('--runtime <id> is required (see agent scan)');
      return { success: false, exitCode: 2 };
    }
    const includeSuperseded = Boolean(
      ctx.flags['include-superseded'] ?? ctx.flags.includeSuperseded,
    );
    const result = await listRuntimeModels(runtime, {
      includeSuperseded,
      ...(runtime === 'claude' ? { allowUserInstall: true } : {}),
    });
    if (
      !result.error &&
      (runtime === 'claude' || runtime === 'codex' || runtime === 'antigravity')
    ) {
      try {
        const version =
          result.claude_code?.version ??
          (await runtimeBinaryVersion(runtime).catch(() => undefined));
        recordCatalog(runtime, catalogIds(result.models), { version }); // feeds the newest-model defaults
      } catch {
        /* the cache only speeds up newer defaults; a listing never fails on it */
      }
    }
    const exitCode = result.error?.code === 'unknown-runtime' ? 2 : result.error ? 1 : 0;

    if (ctx.flags.json || ctx.flags.format === 'json') {
      output.printJson(result);
      return { success: exitCode === 0, exitCode, data: result };
    }
    if (result.claude_code) reportClaudeSkip(result.claude_code);
    if (result.error) {
      output.printError(result.error.message);
      return { success: false, exitCode };
    }
    if (!result.supported) {
      output.writeln(
        result.reason ??
          `${runtime} has no model-listing command — pass a model id its CLI accepts.`,
      );
      return { success: true, data: result };
    }
    output.printTable({
      columns: [
        { key: 'id', header: 'Model', width: 34 },
        { key: 'label', header: 'Label', width: 30 },
        { key: 'effort', header: 'Effort', width: 30 },
      ],
      data: result.models.map((m) => ({
        id: m.default ? `${m.id} (default)` : m.id,
        label: m.alias_of
          ? `${m.label} (alias of ${m.alias_of})`
          : m.resolved_id
            ? `${m.label} → ${m.resolved_id}`
            : m.label,
        effort: m.effort_levels?.join(',') ?? '—',
      })),
    });
    if (result.filtered?.length) {
      output.writeln(formatFilteredNote(result.filtered));
    }
    return { success: true, data: result };
  },
};
