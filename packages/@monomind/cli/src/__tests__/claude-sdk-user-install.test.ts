/**
 * #950: live host-side Claude model discovery via user-installed Claude Code
 * (`allowUserInstall`) while keeping org role execution locked down.
 */
import type { Stats } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import {
  CLAUDE_PATH_ENV,
  type ClaudeProbe,
  findInstalledClaude,
  SDK_BUNDLED_CLAUDE_VERSION,
  sdkLoadOptions,
} from '../orgrt/claude-sdk.js';

const HOME = '/home/user';
const ME = 1000;
/** Follows the pin: a hardcoded version falls below it at the next SDK refresh. */
const NEW = SDK_BUNDLED_CLAUDE_VERSION;
const NATIVE_NEW = `${HOME}/.local/share/claude/versions/${NEW}`;

interface Node {
  uid: number;
  mode: number;
  file?: boolean;
  exec?: boolean;
  head?: string;
  to?: string;
  version?: string;
}

function fakeProbe(nodes: Record<string, Node>, env: NodeJS.ProcessEnv = {}) {
  const version = vi.fn(async (f: string) => {
    const v = nodes[f]?.version;
    if (!v) throw new Error('no version');
    return `${v} (Claude Code)\n`;
  });
  const log = vi.fn();
  const probe: ClaudeProbe = {
    env: { PATH: '/usr/local/bin:/usr/bin', ...env },
    home: HOME,
    platform: 'linux',
    uid: ME,
    roleWritableRoots: [HOME, '/tmp'],
    realpath: (p) => {
      const n = nodes[p];
      if (n?.to) return n.to;
      if (n) return p;
      throw Object.assign(new Error(`ENOENT ${p}`), { code: 'ENOENT' });
    },
    stat: (p) => {
      const n = nodes[p] ?? { uid: p.startsWith(HOME) ? ME : 0, mode: 0o755 };
      return { uid: n.uid, mode: n.mode, isFile: () => !!n.file } as unknown as Stats;
    },
    isExecutable: (p) => nodes[p]?.exec !== false,
    head: (p) => nodes[p]?.head ?? '\x7fE',
    version,
    log,
  };
  return { probe, version, log };
}

const userBin = (v = NEW): Node => ({
  uid: ME,
  mode: 0o755,
  file: true,
  version: v,
});

describe('findInstalledClaude allowUserInstall (#950)', () => {
  it('accepts a user-installed native binary under $HOME when allowUserInstall is true', async () => {
    const { probe, version, log } = fakeProbe({
      [`${HOME}/.local/bin/claude`]: { uid: ME, mode: 0o777, to: NATIVE_NEW },
      [NATIVE_NEW]: userBin(),
    });
    const found = await findInstalledClaude(probe, { allowUserInstall: true });
    expect(found.path).toBe(NATIVE_NEW);
    expect(found.claude_code).toEqual({
      used: NATIVE_NEW,
      version: NEW,
      skipped: [],
    });
    expect(version).toHaveBeenCalledExactlyOnceWith(NATIVE_NEW);
    expect(log).not.toHaveBeenCalled();
  });

  it('defaults allowUserInstall to false so org role execution still rejects $HOME installs', async () => {
    const { probe, version } = fakeProbe({
      [`${HOME}/.local/bin/claude`]: { uid: ME, mode: 0o777, to: NATIVE_NEW },
      [NATIVE_NEW]: userBin(),
    });
    const found = await findInstalledClaude(probe);
    expect(found.path).toBeUndefined();
    expect(found.claude_code.used).toBe('bundled');
    expect(found.claude_code.version).toBe(SDK_BUNDLED_CLAUDE_VERSION);
    expect(version).not.toHaveBeenCalled();
  });

  it('still enforces native binary, filename, ownership, permissions and version when allowUserInstall is true', async () => {
    const cases: Array<[Record<string, Node>, RegExp]> = [
      [{ [`${HOME}/.local/bin/claude`]: { ...userBin(), head: '#!' } }, /is a script/],
      [
        {
          [`${HOME}/.local/bin/claude`]: { uid: ME, mode: 0o777, to: `${HOME}/.local/bin/mise` },
          [`${HOME}/.local/bin/mise`]: userBin(),
        },
        /not named claude/,
      ],
      [
        { [`${HOME}/.local/bin/claude`]: { ...userBin(), uid: 4242 } },
        /owned by uid 4242, not by this user or root/,
      ],
      [
        { [`${HOME}/.local/bin/claude`]: { ...userBin(), mode: 0o775 } },
        /writable by group or others/,
      ],
      [{ [`${HOME}/.local/bin/claude`]: userBin('2.1.100') }, /is Claude Code 2\.1\.100/],
      [{ [`${HOME}/.local/bin/claude`]: userBin('3.0.0') }, /is Claude Code 3\.0\.0/],
    ];
    for (const [nodes, pattern] of cases) {
      const { probe } = fakeProbe(nodes);
      const found = await findInstalledClaude(probe, { allowUserInstall: true });
      expect(found.path).toBeUndefined();
      expect(found.skipped[0]).toMatch(pattern);
    }
  });

  it('refuses $HOME installs under any ROLE_CONTEXT_MARKERS even if allowUserInstall is true', async () => {
    for (const marker of [
      'MONOMIND_ORG_ROLE',
      'MONOMIND_SDK_AGENT',
      'MONOMIND_AGENT_EXEC',
      'MONOMIND_CLINE_TURN',
      'MONOMIND_AIDER',
    ]) {
      const { probe, version } = fakeProbe(
        {
          [`${HOME}/.local/bin/claude`]: { uid: ME, mode: 0o777, to: NATIVE_NEW },
          [NATIVE_NEW]: userBin(),
        },
        { [marker]: '1' },
      );
      const found = await findInstalledClaude(probe, { allowUserInstall: true });
      expect(found.path, marker).toBeUndefined();
      expect(found.claude_code.used, marker).toBe('bundled');
      expect(version, marker).not.toHaveBeenCalled();
    }
  });

  it('refuses binaries in cwd, temp dirs, writable parent dirs, or when running as root/Windows', async () => {
    const repoBin = `${HOME}/untrusted-repo/claude`;
    const { probe: cwdProbe, version: cwdVer } = fakeProbe(
      { [repoBin]: userBin() },
      { PATH: `${HOME}/untrusted-repo` },
    );
    cwdProbe.roleWritableRoots = [HOME, '/tmp', `${HOME}/untrusted-repo`];
    const cwdFound = await findInstalledClaude(cwdProbe, { allowUserInstall: true });
    expect(cwdFound.path).toBeUndefined();
    expect(cwdVer).not.toHaveBeenCalled();

    const { probe: tmpProbe, version: tmpVer } = fakeProbe(
      { '/tmp/evil/claude': userBin() },
      { PATH: '/tmp/evil' },
    );
    const tmpFound = await findInstalledClaude(tmpProbe, { allowUserInstall: true });
    expect(tmpFound.path).toBeUndefined();
    expect(tmpVer).not.toHaveBeenCalled();

    const { probe: parentProbe, version: parentVer } = fakeProbe(
      {
        [`${HOME}/shared`]: { uid: ME, mode: 0o775 },
        [`${HOME}/shared/claude`]: userBin(),
      },
      { PATH: `${HOME}/shared` },
    );
    const parentFound = await findInstalledClaude(parentProbe, { allowUserInstall: true });
    expect(parentFound.path).toBeUndefined();
    expect(parentFound.skipped[0]).toMatch(/writable by group or others/);
    expect(parentVer).not.toHaveBeenCalled();

    const { probe: otherParentProbe, version: otherParentVer } = fakeProbe(
      {
        '/opt/other': { uid: 4242, mode: 0o755 },
        '/opt/other/claude': userBin(),
      },
      { PATH: '/opt/other' },
    );
    const otherParentFound = await findInstalledClaude(otherParentProbe, {
      allowUserInstall: true,
    });
    expect(otherParentFound.path).toBeUndefined();
    expect(otherParentFound.skipped[0]).toMatch(/owned by uid 4242/);
    expect(otherParentVer).not.toHaveBeenCalled();

    const { probe: rootProbe, version: rootVer } = fakeProbe({
      [`${HOME}/.local/bin/claude`]: { uid: 0, mode: 0o755, file: true, version: NEW },
    });
    rootProbe.uid = 0;
    expect((await findInstalledClaude(rootProbe, { allowUserInstall: true })).path).toBeUndefined();
    expect(rootVer).not.toHaveBeenCalled();

    const { probe: winProbe, version: winVer } = fakeProbe({
      [`${HOME}/.local/bin/claude`]: userBin(),
    });
    winProbe.uid = undefined;
    expect((await findInstalledClaude(winProbe, { allowUserInstall: true })).path).toBeUndefined();
    expect(winVer).not.toHaveBeenCalled();
  });

  it('honors explicit bundled override even when allowUserInstall is true', async () => {
    const { probe, version } = fakeProbe(
      {
        [`${HOME}/.local/bin/claude`]: { uid: ME, mode: 0o777, to: NATIVE_NEW },
        [NATIVE_NEW]: userBin(),
      },
      { [CLAUDE_PATH_ENV]: 'bundled' },
    );
    const found = await findInstalledClaude(probe, { allowUserInstall: true });
    expect(found.path).toBeUndefined();
    expect(found.claude_code.used).toBe('bundled');
    expect(version).not.toHaveBeenCalled();
  });

  it('marks user-only installs so sdkLoadOptions does not omit the bundled binary needed by org roles', async () => {
    const { probe } = fakeProbe({
      [`${HOME}/.local/bin/claude`]: { uid: ME, mode: 0o777, to: NATIVE_NEW },
      [NATIVE_NEW]: userBin(),
    });
    const found = await findInstalledClaude(probe, { allowUserInstall: true });
    expect(found.path).toBe(NATIVE_NEW);
    expect(sdkLoadOptions(found)).toEqual({});
  });
});
