// packages/@monomind/cli/src/orgrt/run-model.ts
/**
 * The model a pinned name runs on (#857): no turn runs an older model of a
 * family, so a superseded pin becomes the newest one. A custom endpoint, Bedrock,
 * Vertex or Foundry serves its own ids, so a pin for those is left as written.
 */
import { currentModel, parseModelId } from '../latest-models.js';
import { claudeSettingsEnv, isFirstPartyClaude } from './claude-endpoint.js';
import type { ProviderConfig } from './types.js';

export interface RunModelContext {
  /** Variables the turn adds to this process's environment. */
  env?: Record<string, string | undefined>;
  /** Claude Code settings sources the turn loads. */
  settingSources?: readonly string[];
  cwd?: string;
  /** An org role's provider block, or its named provider's. */
  provider?: Pick<ProviderConfig, 'kind' | 'baseUrl'>;
}

/** True for a provider block that points a role away from the vendor's own API. */
export function isThirdPartyProvider(provider: RunModelContext['provider']): boolean {
  return !!provider?.baseUrl || ['base-url', 'bedrock', 'vertex'].includes(provider?.kind ?? '');
}

export function currentRunModel(model: string, ctx: RunModelContext = {}): string {
  const newer = currentModel(model);
  if (newer === model || isThirdPartyProvider(ctx.provider)) return model;
  if (parseModelId(model)?.runtime !== 'claude') return newer;
  const env = { ...process.env, ...ctx.env };
  const settings = claudeSettingsEnv(ctx.settingSources ?? [], ctx.cwd ?? process.cwd(), env);
  return isFirstPartyClaude({ ...env, ...settings }) ? newer : model;
}
