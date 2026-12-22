// packages/@monomind/cli/src/orgrt/completion-evidence-role.ts
/**
 * The confinement `completion_evidence_verify` re-runs a role's commands in:
 * the role's own authority mask, git guard env and Bash policy
 * (completion-evidence-verify.ts has what this does not cover).
 */

import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { scrubbedEnv, type VerifyEvidenceOptions } from './completion-evidence-verify.js';
import type { RunningOrg } from './daemon-types.js';
import { execDenyViolation, roleExecMask } from './exec-deny.js';
import { gitCommonDir, prepareGitGuard } from './git-guard.js';
import { resolveSessionMask } from './host-isolation.js';
import { roleAuthorityMask } from './role-sandbox.js';
import { projectOrgsDir } from './types.js';

export function roleVerifyOptions(args: {
  running: RunningOrg;
  org: string;
  root: string;
  roleId: string;
  cwd: string;
}): VerifyEvidenceOptions {
  const { running, org, root, roleId, cwd } = args;
  const role = running.def.roles.find((r) => r.id === roleId);
  if (!role) return {};
  const policy = role.policy;
  let mask: string[] | undefined;
  try {
    mask = resolveSessionMask({
      def: running.def,
      role,
      fullAccess: false,
      build: () =>
        roleExecMask({
          bus: running.bus,
          roleId,
          denyExec: policy?.sandbox?.denyExec,
          denyRead: policy?.sandbox?.denyRead,
          homeWriteAllow: policy?.sandbox?.homeWriteAllow,
          writableRoots: [cwd, root, tmpdir(), ...(policy?.sandbox?.allowWrite ?? [])],
          home: homedir(),
          env: process.env,
          authorityMask: roleAuthorityMask({
            bus: running.bus,
            roleId,
            inSdkSandbox: false,
            inProcess: false,
            cwd,
            orgRoot: root,
            fileWrite: policy?.fileWrite,
            allowWrite: policy?.sandbox?.allowWrite,
          }),
        }),
    });
  } catch {
    mask = undefined; // a policy the mask cannot enforce: run nothing
  }
  const safeRole = roleId.replace(/[^A-Za-z0-9_.-]/g, '_');
  // Never above 'read': re-checking evidence has nothing to commit or push.
  const guard = prepareGitGuard({
    level: policy?.git === 'none' ? 'none' : 'read',
    stateDir: join(projectOrgsDir(root), org, 'git-guard', `verify-${safeRole}`),
    // As for a session: the org's repositories, not a test's throwaway ones.
    protectedGitDirs: [...new Set([gitCommonDir(cwd), gitCommonDir(root)])].filter(
      (d): d is string => !!d,
    ),
  });
  const noBash =
    policy?.denyTools?.includes('Bash') ||
    (policy?.allowTools !== undefined && !policy.allowTools.includes('Bash'));
  return {
    mask,
    env: { ...scrubbedEnv(process.env), ...guard?.env },
    blocked: (command) => {
      if (noBash) return `role ${roleId} may not use Bash, so its commands are not run.`;
      const denied = execDenyViolation(command, policy?.sandbox?.denyExec);
      return denied ? `\`${command}\` runs a program denied to the role: ${denied}` : undefined;
    },
  };
}
