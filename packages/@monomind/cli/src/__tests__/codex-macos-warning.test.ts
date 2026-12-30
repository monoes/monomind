import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { validateAction } from '../commands/org-observe-config.js';
import { computeAccessAckHash } from '../orgrt/access-ack.js';
import { ensureFullAccessGrantKey, signAccessAck } from '../orgrt/access-grant-key.js';
import { hostPreflight } from '../orgrt/documents/preflight.js';
import { codexMacOsBelowPushWarnings, gitEnforcementFindings } from '../orgrt/role-sandbox.js';
import { type OrgDef, OrgDefSchema, projectOrgsDir } from '../orgrt/types.js';
import { collectOrgValidation } from '../orgrt/validate-org.js';
import { output } from '../output.js';
import type { CommandContext } from '../types.js';

const MSG = 'codex below push cannot run shell commands on macOS';
const tempDirs: string[] = [];
const origOperatorDir = process.env.MONOMIND_ORGRT_OPERATOR_DIR;

afterEach(() => {
  if (origOperatorDir === undefined) delete process.env.MONOMIND_ORGRT_OPERATOR_DIR;
  else process.env.MONOMIND_ORGRT_OPERATOR_DIR = origOperatorDir;
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function makeOrg(
  roles: Array<Record<string, unknown>>,
  extra: Record<string, unknown> = {},
): OrgDef {
  return OrgDefSchema.parse({
    name: 'codex-test',
    goal: 'test macos codex warning',
    roles,
    ...extra,
  });
}

describe('USE-22: codex below push macOS warning', () => {
  it('gitEnforcementFindings warns on darwin only for codex roles below push', () => {
    const def = makeOrg([
      { id: 'lead', type: 'boss', runtime: 'codex', policy: { git: 'read' } },
      { id: 'committer', reports_to: 'lead', runtime: 'codex', policy: { git: 'commit' } },
      { id: 'pusher', reports_to: 'lead', runtime: 'codex', policy: { git: 'push' } },
      { id: 'claude-dev', reports_to: 'lead', runtime: 'claude', policy: { git: 'read' } },
    ]);

    const mac = gitEnforcementFindings(def, { available: true }, 'darwin');
    const codexMac = mac.warnings.filter((w) => w.includes(MSG));
    expect(codexMac).toHaveLength(2);
    expect(codexMac.some((w) => w.includes('lead'))).toBe(true);
    expect(codexMac.some((w) => w.includes('committer'))).toBe(true);
    expect(codexMac.some((w) => w.includes('pusher'))).toBe(false);
    expect(codexMac.some((w) => w.includes('claude-dev'))).toBe(false);
    expect(mac.errors).toEqual([]);

    const linux = gitEnforcementFindings(def, { available: true }, 'linux');
    expect(linux.warnings.filter((w) => w.includes(MSG))).toEqual([]);
  });

  it('hostPreflight reports the warning on darwin without refusing start', () => {
    const belowPush = makeOrg([
      { id: 'lead', type: 'boss', runtime: 'codex' }, // default policy.git is 'read'
    ]);
    const macPf = hostPreflight(
      belowPush,
      { mask: { available: true }, sandbox: { available: true } },
      'darwin',
    );
    expect(macPf.ok).toBe(true);
    expect(macPf.refusals).toEqual([]);
    expect(macPf.warnings.some((w) => w.includes(MSG) && w.includes('lead'))).toBe(true);

    const linuxPf = hostPreflight(
      belowPush,
      { mask: { available: true }, sandbox: { available: true } },
      'linux',
    );
    expect(linuxPf.warnings.some((w) => w.includes(MSG))).toBe(false);

    const pushOnly = makeOrg([
      { id: 'lead', type: 'boss', runtime: 'codex', policy: { git: 'push' } },
      { id: 'helper', reports_to: 'lead', runtime: 'claude', policy: { git: 'commit' } },
    ]);
    const pushPf = hostPreflight(
      pushOnly,
      { mask: { available: true }, sandbox: { available: true } },
      'darwin',
    );
    expect(pushPf.warnings.some((w) => w.includes(MSG))).toBe(false);
  });

  // reason: the finding is macOS only
  it.skipIf(process.platform !== 'darwin')(
    'org validate prints the finding on macOS for a codex role below push and not for push or claude',
    async () => {
      const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'monomind-codex-mac-'));
      tempDirs.push(cwd);
      const orgsDir = projectOrgsDir(cwd);
      fs.mkdirSync(orgsDir, { recursive: true });

      const lowPriv = {
        name: 'low-codex',
        goal: 'test',
        roles: [{ id: 'worker', type: 'boss', runtime: 'codex', policy: { git: 'commit' } }],
      };
      const pushCodex = {
        name: 'push-codex',
        goal: 'test',
        roles: [{ id: 'worker', type: 'boss', runtime: 'codex', policy: { git: 'push' } }],
      };
      const claudeOrg = {
        name: 'low-claude',
        goal: 'test',
        roles: [{ id: 'worker', type: 'boss', runtime: 'claude', policy: { git: 'commit' } }],
      };
      fs.writeFileSync(path.join(orgsDir, 'low-codex.json'), JSON.stringify(lowPriv));
      fs.writeFileSync(path.join(orgsDir, 'push-codex.json'), JSON.stringify(pushCodex));
      fs.writeFileSync(path.join(orgsDir, 'low-claude.json'), JSON.stringify(claudeOrg));

      const lowRes = collectOrgValidation(cwd, 'low-codex', lowPriv);
      expect(lowRes.warnings.some((w) => w.includes(MSG))).toBe(true);
      expect(
        collectOrgValidation(cwd, 'push-codex', pushCodex).warnings.some((w) => w.includes(MSG)),
      ).toBe(false);
      expect(
        collectOrgValidation(cwd, 'low-claude', claudeOrg).warnings.some((w) => w.includes(MSG)),
      ).toBe(false);

      const captured: string[] = [];
      const origLog = console.log;
      console.log = (...args: unknown[]) => captured.push(args.map(String).join(' '));
      try {
        const res = await validateAction({
          args: ['low-codex'],
          flags: {},
          rawArgs: [],
          cwd,
          interactive: false,
          output,
        } as unknown as CommandContext);
        expect(res.success).toBe(true);
      } finally {
        console.log = origLog;
      }
      expect(captured.join('\n')).toContain(MSG);
    },
  );

  it('skips the macOS codex warning when host_isolation is off', () => {
    const def = makeOrg([{ id: 'lead', type: 'boss', runtime: 'codex', policy: { git: 'read' } }], {
      run_config: { host_isolation: 'off' },
    });
    expect(codexMacOsBelowPushWarnings(def, 'darwin')).toEqual([]);
    expect(
      gitEnforcementFindings(def, { available: true }, 'darwin').warnings.filter((w) =>
        w.includes(MSG),
      ),
    ).toEqual([]);
    expect(
      hostPreflight(
        def,
        { mask: { available: true }, sandbox: { available: true } },
        'darwin',
      ).warnings.filter((w) => w.includes(MSG)),
    ).toEqual([]);
  });

  it('skips the macOS codex warning for an active full-access grant, but still warns when suspended', () => {
    const keyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'monomind-codex-grant-'));
    tempDirs.push(keyDir);
    process.env.MONOMIND_ORGRT_OPERATOR_DIR = keyDir;

    const granted = makeOrg([
      { id: 'lead', type: 'boss', runtime: 'codex', policy: { git: 'read', access: 'full' } },
    ]);
    const role = granted.roles[0];
    const at = '2026-01-01T00:00:00.000Z';
    const by = 'human' as const;
    const hash = computeAccessAckHash(granted, role);
    const key = ensureFullAccessGrantKey(keyDir);
    const sig = signAccessAck({ org: granted.name, role: role.id, hash, at, by, key });
    role.policy = { ...role.policy, access: 'full', access_ack: { by, at, hash, sig } };

    // Active grant: no authority mask and codex sandbox bypassed -> no warning.
    expect(codexMacOsBelowPushWarnings(granted, 'darwin')).toEqual([]);
    expect(
      gitEnforcementFindings(granted, { available: true }, 'darwin').warnings.filter((w) =>
        w.includes(MSG),
      ),
    ).toEqual([]);
    expect(
      hostPreflight(
        granted,
        { mask: { available: true }, sandbox: { available: true } },
        'darwin',
      ).warnings.filter((w) => w.includes(MSG)),
    ).toEqual([]);

    // Suspended grant (missing access_ack): falls back to scoped -> still warns.
    const missingAck = makeOrg([
      { id: 'lead', type: 'boss', runtime: 'codex', policy: { git: 'read', access: 'full' } },
    ]);
    expect(codexMacOsBelowPushWarnings(missingAck, 'darwin')).toHaveLength(1);

    // Suspended grant (invalid signature): falls back to scoped -> still warns.
    const badSig = makeOrg([
      {
        id: 'lead',
        type: 'boss',
        runtime: 'codex',
        policy: { git: 'read', access: 'full', access_ack: { by, at, hash, sig: '00'.repeat(32) } },
      },
    ]);
    expect(codexMacOsBelowPushWarnings(badSig, 'darwin')).toHaveLength(1);

    // Unattended-blocked grant (scheduled without allow_unattended_full_access): still warns.
    const scheduled = makeOrg(
      [{ id: 'lead', type: 'boss', runtime: 'codex', policy: { git: 'read', access: 'full' } }],
      { schedule: '1h' },
    );
    const sRole = scheduled.roles[0];
    const sHash = computeAccessAckHash(scheduled, sRole);
    const sSig = signAccessAck({ org: scheduled.name, role: sRole.id, hash: sHash, at, by, key });
    sRole.policy = {
      ...sRole.policy,
      access: 'full',
      access_ack: { by, at, hash: sHash, sig: sSig },
    };
    expect(codexMacOsBelowPushWarnings(scheduled, 'darwin')).toHaveLength(1);
  });
});
