// packages/@monomind/cli/__tests__/orgrt/operator-toolchain-bundle.test.ts
/**
 * App-bundle Claude Code layout on macOS:
 *   ~/.local/bin/claude -> ~/.local/share/claude/versions/<ver>
 *     -> ~/.local/share/claude/versions/bundles/<id>/claude.app/Contents/MacOS/claude
 * Verifies that on darwin no W_OK accessSync call is made for any path inside
 * a .app bundle (including through symlinks), that stat-based write checks
 * handle owner/group/mode/flags/doubt cases safely, and that the plain and
 * bundle layouts protect the claude binary, its bundle and the versions folder.
 */
import {
  chmodSync,
  constants,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const accessCalls: Array<{ path: string; mode: number | undefined }> = [];

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    accessSync: (p: Parameters<typeof actual.accessSync>[0], mode?: number) => {
      const s = String(p);
      accessCalls.push({ path: s, mode });
      if (mode === actual.constants.W_OK && /\.app(?:[\\/]|$)/i.test(s)) {
        return;
      }
      return actual.accessSync(p, mode);
    },
  };
});

import {
  appBundleRoot,
  canWriteFromStat,
  canWritePath,
  isAppBundlePath,
  type WriteAccessProbe,
} from '../../src/orgrt/app-bundle-access.js';
import { seatbeltMaskArgs } from '../../src/orgrt/authority-mask-seatbelt.js';
import {
  operatorMountPoints,
  operatorProtectedPaths,
} from '../../src/orgrt/operator-protected-paths.js';
import {
  installRoots,
  mountPointAncestors,
  resetToolchainMemo,
  roleWritable,
  toolchainPaths,
} from '../../src/orgrt/operator-toolchain-paths.js';

const dirs: string[] = [];
const scratch = (prefix: string) => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(d);
  return d;
};

const exe = (p: string, body = '#!/bin/sh\necho REAL\n') => {
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, body);
  chmodSync(p, 0o755);
};

const link = (target: string, p: string) => {
  mkdirSync(dirname(p), { recursive: true });
  symlinkSync(target, p);
};

const buildBundleLayout = (home: string, ver = '2.1.358', id = 'abc123') => {
  const bundle = join(home, '.local/share/claude/versions/bundles', id, 'claude.app');
  const bin = join(bundle, 'Contents/MacOS/claude');
  const verLink = join(home, '.local/share/claude/versions', ver);
  const binLink = join(home, '.local/bin/claude');
  exe(bin);
  link(bin, verLink);
  link(verLink, binLink);
  return {
    claudeDir: join(home, '.local/share/claude'),
    versionsDir: join(home, '.local/share/claude/versions'),
    bundle,
    bin,
    verLink,
    binLink,
  };
};

const withPlatform = (plat: NodeJS.Platform, fn: () => void) => {
  const orig = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: plat, configurable: true });
  try {
    fn();
  } finally {
    if (orig) Object.defineProperty(process, 'platform', orig);
  }
};

const hasBundleSegment = (p: string) => /\.app(?:[\\/]|$)/i.test(p);

beforeEach(() => {
  accessCalls.length = 0;
  resetToolchainMemo();
});

afterEach(() => {
  vi.restoreAllMocks();
  resetToolchainMemo();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('Claude Code app-bundle layout protection', () => {
  it('protects the claude binary, its bundle and the versions folder in both plain and bundle layouts', () => {
    const plainHome = scratch('tc-plain-');
    const plainBin = join(plainHome, '.local/share/claude/versions/2.1.226');
    exe(plainBin);
    link(plainBin, join(plainHome, '.local/bin/claude'));
    const plainPaths = toolchainPaths({
      home: plainHome,
      env: { PATH: join(plainHome, '.local/bin') },
      execPath: join(plainHome, 'none'),
      packageRoot: null,
    });
    expect(plainPaths).toContain(join(plainHome, '.local/share/claude'));
    expect(plainPaths).toContain(join(plainHome, '.local/bin'));

    const bundleHome = scratch('tc-bundle-');
    const layout = buildBundleLayout(bundleHome);
    expect(installRoots(layout.bin, bundleHome)).toEqual([layout.claudeDir]);

    let bundlePaths: string[] = [];
    let protectedList: string[] = [];
    let seatbelt: string[] = [];
    withPlatform('darwin', () => {
      accessCalls.length = 0;
      const env = { PATH: join(bundleHome, '.local/bin') };
      bundlePaths = toolchainPaths({
        home: bundleHome,
        env,
        execPath: join(bundleHome, 'none'),
        packageRoot: null,
      });
      const root = scratch('tc-org-');
      protectedList = operatorProtectedPaths({ home: bundleHome, env, orgRoot: root, cwd: root });
      seatbelt = seatbeltMaskArgs({
        home: bundleHome,
        env,
        roots: [root],
        orgRoot: root,
        cwd: root,
        hidden: [],
      });
    });

    expect(bundlePaths).toContain(layout.claudeDir);
    expect(bundlePaths).toContain(join(bundleHome, '.local/bin'));
    expect(protectedList).toContain(layout.claudeDir);
    expect(protectedList).toContain(join(bundleHome, '.local/bin'));
    expect(seatbelt[1]).toContain(`(deny file-write* (subpath "${layout.claudeDir}"))`);

    for (const target of [layout.versionsDir, layout.verLink, layout.bundle, layout.bin]) {
      expect(
        bundlePaths.some((root) => target === root || target.startsWith(`${root}/`)),
        `${target} should be covered by ${JSON.stringify(bundlePaths)}`,
      ).toBe(true);
    }

    const badWOk = accessCalls.filter(
      (c) =>
        c.mode === constants.W_OK &&
        (hasBundleSegment(c.path) || c.path === layout.binLink || c.path === layout.verLink),
    );
    expect(badWOk).toEqual([]);
  });

  it('installRoots handles plain, versions/bundles/<id>/claude.app, nested bundles, standalone bundles and generic parents', () => {
    const home = scratch('tc-roots-');
    expect(installRoots(join(home, '.local/share/claude/versions/2.1.226'), home)).toEqual([
      join(home, '.local/share/claude'),
    ]);
    expect(
      installRoots(
        join(home, '.local/share/claude/versions/bundles/id1/claude.app/Contents/MacOS/claude'),
        home,
      ),
    ).toEqual([join(home, '.local/share/claude')]);
    expect(
      installRoots(
        join(
          home,
          '.local/share/claude/versions/bundles/id1/claude.app/Contents/Helpers/Helper.app/Contents/MacOS/h',
        ),
        home,
      ),
    ).toEqual([join(home, '.local/share/claude')]);
    expect(
      installRoots(
        join(home, '.local/share/claude/versions/2.1.358/claude.app/Contents/MacOS/claude'),
        home,
      ),
    ).toEqual([join(home, '.local/share/claude')]);
    expect(
      installRoots(join(home, 'Applications/Claude.app/Contents/MacOS/claude'), home),
    ).toEqual([join(home, 'Applications/Claude.app')]);
    expect(
      installRoots(
        join(home, '.local/share/versions/bundles/id1/claude.app/Contents/MacOS/claude'),
        home,
      ),
    ).toEqual([join(home, '.local/share/versions')]);
  });

  it('never calls accessSync with W_OK on darwin for app bundle paths, symlinks into them, or mountPointAncestors', () => {
    const home = scratch('tc-darwin-');
    const layout = buildBundleLayout(home);
    const root = scratch('tc-org2-');

    withPlatform('darwin', () => {
      accessCalls.length = 0;
      expect(roleWritable(layout.bin)).toBe(true);
      expect(roleWritable(layout.bundle)).toBe(true);
      expect(roleWritable(layout.verLink)).toBe(true);
      expect(roleWritable(layout.binLink)).toBe(true);
      const anchors = mountPointAncestors([layout.bin], { home, roots: [] });
      expect(anchors).toContain(join(home, '.local/share'));
      expect(anchors).toContain(layout.claudeDir);
      expect(anchors).toContain(layout.bundle);

      // Explicit MONOMIND_CLAUDE_PATH pointing to the bundle (without PATH).
      const explicitEnv = { MONOMIND_CLAUDE_PATH: layout.binLink };
      expect(
        operatorMountPoints({ home, env: explicitEnv, orgRoot: root, cwd: root }),
      ).toContain(layout.bundle);

      const badCalls = accessCalls.filter(
        (c) =>
          c.mode === constants.W_OK &&
          (hasBundleSegment(c.path) || c.path === layout.binLink || c.path === layout.verLink),
      );
      expect(badCalls).toEqual([]);

      // Non-bundle paths on darwin still use accessSync(W_OK).
      accessCalls.length = 0;
      expect(roleWritable(layout.claudeDir)).toBe(true);
      expect(
        accessCalls.some((c) => c.path === layout.claudeDir && c.mode === constants.W_OK),
      ).toBe(true);
    });
  });

  it('keeps accessSync(W_OK) on non-darwin platforms for bundle-like paths', () => {
    const home = scratch('tc-linux-');
    const layout = buildBundleLayout(home);

    withPlatform('linux', () => {
      accessCalls.length = 0;
      expect(roleWritable(layout.bin)).toBe(true);
      expect(accessCalls.some((c) => c.path === layout.bin && c.mode === constants.W_OK)).toBe(
        true,
      );
    });
  });
});

describe('app-bundle stat-based write checks (cross-platform via injectable probe)', () => {
  const bundleBin = '/fake/claude.app/Contents/MacOS/claude';

  it('detects .app components case-insensitively and through resolved links', () => {
    expect(appBundleRoot('/a/Claude.APP/Contents/MacOS/claude')).toBe('/a/Claude.APP');
    expect(appBundleRoot('/a/foo.app.bak/bin/claude')).toBeUndefined();
    expect(isAppBundlePath('/a/bin/claude', () => bundleBin)).toBe(true);
    expect(isAppBundlePath('/a/bin/claude', () => '/a/versions/2.1.226')).toBe(false);
  });

  it('decides writability from owner, group, supplementary groups, mode bits and immutable flags without calling accessSync', () => {
    const access = vi.fn();
    const check = (
      st: { uid: number; gid: number; mode: number; flags?: number },
      ids: Partial<WriteAccessProbe> = {},
    ) =>
      canWritePath(bundleBin, {
        platform: 'darwin',
        accessSync: access,
        statSync: () => st,
        realPath: (p) => p,
        uid: 501,
        gid: 20,
        groups: [20, 80],
        ...ids,
      });

    // Owner bits
    expect(check({ uid: 501, gid: 20, mode: 0o755 })).toBe(true);
    expect(check({ uid: 501, gid: 20, mode: 0o555 })).toBe(false);
    // Group bits (primary & supplementary)
    expect(check({ uid: 0, gid: 20, mode: 0o775 })).toBe(true);
    expect(check({ uid: 0, gid: 80, mode: 0o775 })).toBe(true);
    expect(check({ uid: 0, gid: 80, mode: 0o755 })).toBe(false);
    expect(check({ uid: 0, gid: 0, mode: 0o775 })).toBe(false);
    // Other bits
    expect(check({ uid: 0, gid: 0, mode: 0o757 })).toBe(true);
    expect(check({ uid: 0, gid: 0, mode: 0o755 })).toBe(false);
    // Root
    expect(check({ uid: 501, gid: 20, mode: 0o555 }, { uid: 0 })).toBe(true);
    // Immutable flags (UF_IMMUTABLE / SF_IMMUTABLE)
    expect(check({ uid: 501, gid: 20, mode: 0o755, flags: 0x0002 })).toBe(false);
    expect(check({ uid: 0, gid: 0, mode: 0o755, flags: 0x20000 }, { uid: 0 })).toBe(false);
    // When in doubt: answer writable
    expect(check({ uid: 0, gid: 0, mode: 0o755 }, { uid: undefined })).toBe(true);
    expect(check({ uid: 0, gid: 80, mode: 0o775 }, { groups: undefined })).toBe(true);
    expect(check({ uid: 0, gid: 80, mode: 0o755 }, { groups: undefined })).toBe(false);

    expect(access).not.toHaveBeenCalled();
  });

  it('handles stat errors safely: ENOENT returns false, unexpected errors err on writable', () => {
    const enoent = Object.assign(new Error('missing'), { code: 'ENOENT' });
    const eio = Object.assign(new Error('io'), { code: 'EIO' });
    expect(
      canWriteFromStat(bundleBin, {
        statSync: () => {
          throw enoent;
        },
      }),
    ).toBe(false);
    expect(
      canWriteFromStat(bundleBin, {
        statSync: () => {
          throw eio;
        },
        lstatSync: () => ({ uid: 501, gid: 20, mode: 0o755 }),
      }),
    ).toBe(true);
  });

  it('roleWritable checks parent dir when bundle binary is 0o555 but parent is writable, and returns false when both are root 0o755', () => {
    const access = vi.fn();
    const roBinWritableParent = (p: string) =>
      p === bundleBin ? { uid: 501, gid: 20, mode: 0o555 } : { uid: 501, gid: 20, mode: 0o755 };
    expect(
      roleWritable(bundleBin, {
        platform: 'darwin',
        accessSync: access,
        statSync: roBinWritableParent,
        lstatSync: roBinWritableParent,
        realPath: (p) => p,
        uid: 501,
        gid: 20,
        groups: [20],
      }),
    ).toBe(true);

    const rootOnly = () => ({ uid: 0, gid: 0, mode: 0o755 });
    expect(
      roleWritable(bundleBin, {
        platform: 'darwin',
        accessSync: access,
        statSync: rootOnly,
        lstatSync: rootOnly,
        realPath: (p) => p,
        uid: 501,
        gid: 20,
        groups: [20],
      }),
    ).toBe(false);
    expect(access).not.toHaveBeenCalled();
  });
});
