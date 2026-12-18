// packages/@monomind/cli/src/orgrt/host-isolation.ts
/**
 * `run_config.host_isolation: "off"` (#934): the org's roles start WITHOUT the
 * authority mask (bubblewrap / Seatbelt / the Windows restricted token), on every
 * platform. Needed on native Windows today: Schannel refuses HTTPS for any token
 * with restricting SIDs, so codex roles cannot work under the mask there.
 *
 * Off disables only the mask. The Claude SDK sandbox, the file-tool rules, the
 * git guard and the daemon-side decision gates are separate layers and stay.
 */
import type { OrgRole } from './types.js';

/** True when the signed org definition switches the authority mask off. */
export function hostIsolationOff(def: { run_config?: unknown } | undefined): boolean {
  return (def?.run_config as { host_isolation?: string } | undefined)?.host_isolation === 'off';
}

/** Role policies that only the mask can enforce refuse the role rather than silently drop. */
export function assertNoMaskOnlyPolicy(role: OrgRole): void {
  const sb = role.policy?.sandbox;
  const asked = sb?.denyExec?.length
    ? 'denyExec'
    : sb?.denyRead?.length
      ? 'denyRead'
      : sb?.homeWriteAllow !== undefined
        ? 'homeWriteAllow'
        : undefined;
  if (!asked) return;
  throw Object.assign(
    new Error(
      `policy.sandbox.${asked} is set for role ${role.id} but run_config.host_isolation is "off" (no authority mask to enforce it): refusing to start the role; remove the policy or the "off"`,
    ),
    { fatal: true, noOrgRestart: true },
  );
}

/**
 * The mask a session launches its runner in: none for a full-access role or when the org
 * switched the mask off, else whatever `build` makes. `build` is not called when off.
 */
export function resolveSessionMask(args: {
  def: { run_config?: unknown } | undefined;
  role: OrgRole;
  fullAccess: boolean;
  build: () => string[] | undefined;
}): string[] | undefined {
  if (args.fullAccess) return undefined;
  if (!hostIsolationOff(args.def)) return args.build();
  assertNoMaskOnlyPolicy(args.role);
  return undefined;
}
