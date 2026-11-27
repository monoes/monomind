// tests/eval/org/support/mac-layers.ts
//
// macOS (#858). Every role of the sweep kits carries policy.sandbox.denyExec, denyRead and homeWriteAllow.
// Those need bind mounts, which the Seatbelt mask does not have, so the runtime refuses to start such a role
// on darwin (orgrt/exec-deny.ts, #768). A kit therefore runs on Linux only. A scripted daemon run that
// asserts nothing about those three layers (its roles run no command) drops them on darwin, so the daemon,
// relay and document-tool behaviour it does assert is covered there too. Elsewhere nothing changes.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { bubblewrapRuns } from '../../../../packages/@monomind/cli/src/__tests__/bwrap-probe.js';
import { authorityMaskAvailability } from '../../../../packages/@monomind/cli/src/orgrt/authority-mask.js';
import { sandboxAvailability } from '../../../../packages/@monomind/cli/src/orgrt/role-sandbox-restrictions.js';

/** Whether a scripted run of a kit's roles can start here once `dropBindMountLayers` has run. */
export function scriptedKitRolesStart(suite: string): boolean {
  const mac = process.platform === 'darwin';
  if (!mac && !bubblewrapRuns(suite)) return false;
  // macOS: the Seatbelt mask must run (it does not nest inside another sandbox)
  const mask = mac ? authorityMaskAvailability() : { available: true };
  // the roles' SDK sandbox is in mode `required` (#803)
  const missing = [mask, sandboxAvailability()].find((a) => !a.available);
  if (missing) console.warn(`${suite}: skipped, the roles' sandbox cannot run (${missing.reason})`);
  return !missing;
}

/** On darwin, remove the bind-mount layers from every role of a prepared trial's org definition. */
export function dropBindMountLayers(root: string, name: string): void {
  if (process.platform !== 'darwin') return;
  const path = join(root, '.monomind/orgs', `${name}.json`);
  const def = JSON.parse(readFileSync(path, 'utf8'));
  for (const { policy } of def.roles) {
    delete policy?.sandbox?.denyExec;
    delete policy?.sandbox?.denyRead;
    delete policy?.sandbox?.homeWriteAllow;
  }
  writeFileSync(path, JSON.stringify(def, null, 2));
}
