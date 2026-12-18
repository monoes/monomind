// #934: run_config.host_isolation "off" starts a role without the authority mask.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ALLOW_UNCONFINED_ENV } from '../../src/orgrt/org-sign-review.js';
import { authorityMaskArgs, maskedCommand } from '../../src/orgrt/authority-mask.js';
import { assertNoMaskOnlyPolicy, hostIsolationOff, resolveSessionMask } from '../../src/orgrt/host-isolation.js';
import { enforceConfinement, unconfinedRoles } from '../../src/orgrt/org-sign-review.js';
import { OrgDefSchema } from '../../src/orgrt/types.js';
import { mkdtempSync } from '../../src/__tests__/tmp-track.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const parse = (host_isolation?: string) =>
  OrgDefSchema.parse({
    name: 'o',
    goal: 'g',
    roles: [{ id: 'a', title: 'A', type: 'coder', responsibilities: [] }],
    run_config: host_isolation === undefined ? {} : { host_isolation },
  });
const role = (sandbox?: object) => ({ id: 'a', policy: sandbox ? { sandbox } : undefined }) as any;

describe('host_isolation "off" (#934)', () => {
  it('the schema accepts "off" next to strict and best-effort, and rejects others', () => {
    for (const v of ['strict', 'best-effort', 'off']) expect(parse(v).run_config.host_isolation).toBe(v);
    expect(() => parse('none')).toThrow();
  });

  it('is on only for "off"', () => {
    expect(hostIsolationOff(parse('off'))).toBe(true);
    for (const v of [undefined, 'strict', 'best-effort']) expect(hostIsolationOff(parse(v))).toBe(false);
    expect(hostIsolationOff(undefined)).toBe(false);
  });

  for (const platform of ['win32', 'linux', 'darwin'] as NodeJS.Platform[]) {
    it(`${platform}: the role command is not wrapped with "off", and is wrapped by default and "strict"`, () => {
      const root = mkdtempSync(join(tmpdir(), 'hi-off-'));
      const build = vi.fn(() =>
        authorityMaskArgs({ home: root, env: {}, roots: [root], orgRoot: root, platform }),
      );
      const wrapped = (v?: string) => {
        build.mockClear();
        const mask = resolveSessionMask({ def: parse(v), role: role(), fullAccess: false, build });
        return { mask, cmd: maskedCommand(mask, 'codex', ['exec', '-']) };
      };
      const off = wrapped('off');
      expect(off.mask).toBeUndefined();
      expect(off.cmd).toEqual(['codex', ['exec', '-']]);
      expect(build).not.toHaveBeenCalled();
      for (const v of [undefined, 'strict', 'best-effort']) {
        const on = wrapped(v);
        expect(build, String(v)).toHaveBeenCalledTimes(1);
        expect(on.mask?.length, String(v)).toBeGreaterThan(0);
        expect(on.cmd[0], String(v)).not.toBe('codex');
        // win32 passes the program as base64 behind the launcher; the others as plain argv
        if (platform === 'win32') expect(on.cmd[1], String(v)).toContain('-File');
        else expect(on.cmd[1], String(v)).toContain('codex');
      }
    });
  }

  it('a full-access role never builds a mask, off or not', () => {
    const build = vi.fn(() => ['x']);
    expect(resolveSessionMask({ def: parse(), role: role(), fullAccess: true, build })).toBeUndefined();
    expect(build).not.toHaveBeenCalled();
  });

  it('refuses a role whose policy only the mask can enforce, instead of dropping it', () => {
    for (const sb of [{ denyExec: ['git'] }, { denyRead: ['/x'] }, { homeWriteAllow: [] }])
      expect(() => assertNoMaskOnlyPolicy(role(sb))).toThrow(/host_isolation is "off"/);
    expect(() => assertNoMaskOnlyPolicy(role({ allowWrite: ['/x'] }))).not.toThrow();
    expect(() =>
      resolveSessionMask({ def: parse('off'), role: role({ denyExec: ['git'] }), fullAccess: false, build: () => undefined }),
    ).toThrow(/denyExec/);
  });
});

describe('host_isolation "off" and the unconfined-roles gate (#934)', () => {
  const raw = (host_isolation?: string) => ({
    roles: [{ id: 'dev', runtime: 'codex' }],
    run_config: host_isolation ? { host_isolation } : {},
  });
  const sdk = { available: true };
  const mask = { available: true };

  afterEach(() => vi.unstubAllEnvs());

  it('a role the mask would confine is unconfined with "off", so the start needs --allow-unconfined', () => {
    expect(unconfinedRoles(raw(), { sdkSandbox: sdk, mask })).toEqual([]);
    expect(unconfinedRoles(raw('strict'), { sdkSandbox: sdk, mask })).toEqual([]);
    const loose = unconfinedRoles(raw('off'), { sdkSandbox: sdk, mask });
    expect(loose).toHaveLength(1);
    expect(loose[0]?.why).toMatch(/host_isolation is "off"/);
    vi.stubEnv(ALLOW_UNCONFINED_ENV, '');
    expect(() => enforceConfinement(raw('off'), 'o', { warn: () => {} })).toThrow(/allow-unconfined/);
    expect(enforceConfinement(raw('off'), 'o', { allowUnconfined: true, warn: () => {} })).toHaveLength(1);
  });
});
