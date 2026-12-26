// packages/@monomind/cli/src/orgrt/org-browsers.ts
// Org-run browser teardown: close monobrowse browsers proven by recorded leases
// whose profile directories sit inside daemon-recorded temp roots (a session's
// private role tmpdir before its removal, or all remaining run tmpdirs plus the
// daemon temp root before releaseRunTmpdirs at org stop).
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { monomindDir } from '../utils/setup-dir.mjs';
import type { OrgBus } from './bus.js';
import { listRunTmpdirs, roleTmpBase } from './role-tmpdir.js';

export const ROLE_BROWSER_LEASES_SUBDIR = '.monobrowse-org-leases';

/** Lease directory passed to a role session (inside its always-writable private
 *  role tmpdir when available, else under `<monomindDir>/monobrowse/org-leases`). */
export function orgBrowserLeasesDir(orgRoot: string, roleTmpdir?: string): string {
  return roleTmpdir
    ? join(roleTmpdir, ROLE_BROWSER_LEASES_SUBDIR)
    : join(monomindDir(orgRoot), 'monobrowse', 'org-leases');
}

/** Close only browsers whose profile lies directly inside `sessionTmpdir`
 *  (called right before `removeRoleTmpdir(sessionTmpdir)` so a browser still
 *  used by another session of the same role is untouched). */
export async function closeSessionBrowsersForTmpdir(opts: {
  org: string;
  run: string | undefined;
  role: string;
  orgRoot: string;
  sessionTmpdir: string;
  bus: OrgBus;
}): Promise<void> {
  if (!opts.run) return;
  try {
    const { closeOrgBrowsers } = await import('@monoes/monobrowse');
    const sharedDir = join(monomindDir(opts.orgRoot), 'monobrowse', 'org-leases');
    const res = await closeOrgBrowsers({
      leasesDirs: [join(opts.sessionTmpdir, ROLE_BROWSER_LEASES_SUBDIR), sharedDir],
      allowedProfileRoots: [opts.sessionTmpdir],
      orgName: opts.org,
      runId: opts.run,
    });
    if (res.closed > 0) {
      opts.bus.emit({
        type: 'audit',
        from: opts.role,
        reason: 'org-browsers-closed',
        msg: `closed ${res.closed} browser(s) launched in role "${opts.role}" session`,
        data: { ...res, role: opts.role },
      });
    }
  } catch {
    /* best-effort — browser teardown must not block session cleanup */
  }
}

/** Close all remaining browsers recorded for `(org, run)` whose profiles lie
 *  directly inside the daemon's temp root or any daemon-recorded role tmpdir
 *  for this run. Must be called BEFORE `releaseRunTmpdirs(org, run)`. */
export async function closeOrgRunBrowsers(opts: {
  org: string;
  run: string;
  orgRoot: string;
  bus: OrgBus;
}): Promise<void> {
  try {
    const { closeOrgBrowsers } = await import('@monoes/monobrowse');
    const runTmpdirs = listRunTmpdirs(opts.org, opts.run);
    const allowedProfileRoots = [...new Set([roleTmpBase(), tmpdir(), ...runTmpdirs])];
    const sharedDir = join(monomindDir(opts.orgRoot), 'monobrowse', 'org-leases');
    const leasesDirs = [sharedDir, ...runTmpdirs.map((d) => join(d, ROLE_BROWSER_LEASES_SUBDIR))];
    const res = await closeOrgBrowsers({
      leasesDirs,
      allowedProfileRoots,
      orgName: opts.org,
      runId: opts.run,
    });
    if (res.closed > 0) {
      opts.bus.emit({
        type: 'audit',
        reason: 'org-browsers-closed',
        msg: `closed ${res.closed} browser(s) launched by this org run`,
        data: { ...res },
      });
    }
  } catch {
    /* best-effort — browser teardown must not block org stop */
  }
}
