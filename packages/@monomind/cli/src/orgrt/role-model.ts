// packages/@monomind/cli/src/orgrt/role-model.ts
/** The model an org role runs on, for the session and for the dry run alike. */
import type { OrgBus } from './bus.js';
import type { resolveRoleProvider } from './provider.js';
import { currentRunModel } from './run-model.js';
import { resolveModel } from './session-prompt.js';
import type { OrgRole, ProviderConfig } from './types.js';

export interface RoleModelSources {
  /** The cost tier's model, when the role is tiered. */
  tierModel?: string;
  /** The named provider's configured default model. */
  providerDefault?: string;
  /** The role's provider block, or its named provider's. */
  provider?: ProviderConfig;
  runtime?: string;
  /** Where the session runs, for the settings files it loads. */
  cwd?: string;
}

export interface RoleModel {
  /** What the org definition (or a default) names; undefined means the runtime CLI picks its own default. */
  pinned: string | undefined;
  /** What runs: `pinned`, the newest of its family when it is superseded, or undefined for the runtime default. */
  model: string | undefined;
}

/** Precedence: explicit adapter_config.model > tier > named-provider default >
 *  runtime default; then the newest of that model's family (run-model.ts). */
export function roleModel(role: OrgRole, from: RoleModelSources): RoleModel {
  const provider = role.provider ?? from.provider;
  const pinned =
    role.adapter_config?.model ??
    from.tierModel ??
    from.providerDefault ??
    resolveModel({ ...role, provider }, from.runtime, provider?.vendor);
  if (pinned === undefined) return { pinned: undefined, model: undefined };
  const model = currentRunModel(pinned, {
    provider,
    // A role never inherits an ambient endpoint (resolveProviderEnv).
    env: { ANTHROPIC_BASE_URL: undefined },
    settingSources: role.policy?.access === 'full' ? role.policy.settings : [],
    cwd: from.cwd,
  });
  return { pinned, model };
}

/** roleModel() for a starting session, which says on the bus when a superseded
 *  model was replaced. */
export function sessionModel(
  bus: OrgBus,
  role: OrgRole,
  tier: { model: string } | undefined,
  prov: ReturnType<typeof resolveRoleProvider>,
  cwd: string,
): string | undefined {
  const { pinned, model } = roleModel(role, {
    tierModel: tier?.model,
    providerDefault: prov.defaultModel,
    provider: prov.cfg,
    runtime: role.runtime,
    cwd,
  });
  if (pinned && model && model !== pinned) {
    const msg = `model ${pinned} is superseded; this session runs on ${model}`;
    bus.emit({ type: 'audit', from: role.id, reason: 'model-superseded', msg });
  }
  return model;
}
