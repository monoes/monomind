/**
 * #950: live host-side Claude model discovery via user-installed Claude Code
 * (`allowUserInstall`) while keeping org role execution locked down.
 */
import type { Stats } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import {
  type ClaudeProbe,
  findInstalledClaude,
  SDK_BUNDLED_CLAUDE_VERSION,
} from '../orgrt/claude-sdk.js';

const HOME = '/home/op';
const ME = 1000;
const NATIVE_NEW = `${HOME}/.local/share/claude/versions/2.1.355`;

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

const userBin = (v = '2.1.355'): Node => ({
  uid: ME,
  mode: 0o755,
  file: true,
  version: v,
});

describe('findInstalledClaude allowUserInstall (#950)', () => {
  it('accepts a user-installed native binary under $HOME when allowUserInstall is true', async () => {
    const { probe, version, log } = fakeProbe({
      [`${HOME}/.local/bin/claude`]: { uid: ME, mode: 0o777, to: NATIVE_NEW },
      [NATIVE_NEW]: userBin('2.1.355'),
    });
    const found = await findInstalledClaude(probe, { allowUserInstall: true });
    expect(found.path).toBe(NATIVE_NEW);
    expect(found.claude_code).toEqual({
      used: NATIVE_NEW,
      version: '2.1.355',
      skipped: [],
    });
    expect(version).toHaveBeenCalledExactlyOnceWith(NATIVE_NEW);
    expect(log).not.toHaveBeenCalled();
  });

  it('defaults allowUserInstall to false so org role execution still rejects $HOME installs', async () => {
    const { probe, version } = fakeProbe({
      [`${HOME}/.local/bin/claude`]: { uid: ME, mode: 0o777, to: NATIVE_NEW },
      [NATIVE_NEW]: userBin('2.1.355'),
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
});
