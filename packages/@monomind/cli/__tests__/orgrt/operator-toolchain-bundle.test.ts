// packages/@monomind/cli/__tests__/orgrt/operator-toolchain-bundle.test.ts
/**
 * App-bundle Claude Code layout on macOS:
 *   ~/.local/bin/claude -> ~/.local/share/claude/versions/<ver>
 *     -> ~/.local/share/claude/versions/bundles/<id>/claude.app/Contents/MacOS/claude
 * Verifies no W_OK accessSync call on darwin for .app paths (including through
 * symlinks), stat-based write checks, layout-scoped installRoots, and full-list
 * parity (toolchainPaths, operatorProtectedPaths, mountPointAncestors) across
 * plain, bundle, corp.app home, web.app org root, and apps/web.app layouts.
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
      if (mode === actual.constants.W_OK && /\.app(?:[\\/]|$)/i.test(s)) return;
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
  isOperatorProtected,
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
import { realPath } from '../../src/orgrt/policy-paths.js';

const dirs: string[] = [];
const scratch = (prefix: string) => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(d);
  return d;
};
const exe = (p: string) => {
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, '#!/bin/sh\necho REAL\n');
  chmodSync(p, 0o755);
};
const link = (target: string, p: string) => {
  mkdirSync(dirname(p), { recursive: true });
  symlinkSync(target, p);
};
const buildPlain = (home: string, ver = '2.1.226') => {
  const bin = join(home, '.local/share/claude/versions', ver);
  const binLink = join(home, '.local/bin/claude');
  exe(bin);
  link(bin, binLink);
  return { claudeDir: join(home, '.local/share/claude'), bin, binLink };
};
const buildBundle = (home: string, ver = '2.1.358', id = 'abc123') => {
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
const normAll = (paths: string[], reps: Array<[string, string]>) =>
  paths.map((p) => reps.reduce((acc, [a, b]) => acc.replaceAll(a, b), p)).sort();

const collectLists = (home: string, env: NodeJS.ProcessEnv, orgRoot: string) => {
  resetToolchainMemo();
  const ctx = { home, env, orgRoot, cwd: orgRoot };
  const tc = toolchainPaths({
    home,
    env,
    execPath: join(home, 'none'),
    packageRoot: null,
    exclude: [orgRoot],
  });
  const prot = operatorProtectedPaths(ctx);
  return { tc, prot, mp: mountPointAncestors(prot, { home, roots: [orgRoot] }), omp: operatorMountPoints(ctx) };
};

const expectListsEqual = (
  a: ReturnType<typeof collectLists>,
  repsA: Array<[string, string]>,
  b: ReturnType<typeof collectLists>,
  repsB: Array<[string, string]>,
) => {
  expect(normAll(b.tc, repsB)).toEqual(normAll(a.tc, repsA));
  expect(normAll(b.prot, repsB)).toEqual(normAll(a.prot, repsA));
  expect(normAll(b.mp, repsB)).toEqual(normAll(a.mp, repsA));
  expect(normAll(b.omp, repsB)).toEqual(normAll(a.omp, repsA));
};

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
    buildPlain(plainHome);
    const plainPaths = toolchainPaths({
      home: plainHome,
      env: { PATH: join(plainHome, '.local/bin') },
      execPath: join(plainHome, 'none'),
      packageRoot: null,
    });
    expect(plainPaths).toEqual(
      expect.arrayContaining([join(plainHome, '.local/share/claude'), join(plainHome, '.local/bin')]),
    );

    const bundleHome = scratch('tc-bundle-');
    const layout = buildBundle(bundleHome);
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
      seatbelt = seatbeltMaskArgs({ home: bundleHome, env, roots: [root], orgRoot: root, cwd: root, hidden: [] });
    });

    expect(bundlePaths).toEqual(expect.arrayContaining([layout.claudeDir, join(bundleHome, '.local/bin')]));
    expect(protectedList).toEqual(expect.arrayContaining([layout.claudeDir, join(bundleHome, '.local/bin')]));
    expect(seatbelt[1]).toContain(`(deny file-write* (subpath "${layout.claudeDir}"))`);
    for (const target of [layout.versionsDir, layout.verLink, layout.bundle, layout.bin]) {
      expect(bundlePaths.some((r) => target === r || target.startsWith(`${r}/`))).toBe(true);
    }
    const badWOk = accessCalls.filter(
      (c) =>
        c.mode === constants.W_OK &&
        (hasBundleSegment(c.path) || c.path === layout.binLink || c.path === layout.verLink),
    );
    expect(badWOk).toEqual([]);
  });

  it('installRoots matches only versions/(bundles/<id>/|<id>/)?<X>.app/... using the innermost matching bundle', () => {
    const home = scratch('tc-roots-');
    const claudeDir = join(home, '.local/share/claude');
    for (const rel of [
      'versions/2.1.226',
      'versions/bundles/id1/claude.app/Contents/MacOS/claude',
      'versions/bundles/id1/claude.app/Contents/Helpers/Helper.app/Contents/MacOS/h',
      'versions/2.1.358/claude.app/Contents/MacOS/claude',
      'versions/claude.app/Contents/MacOS/claude',
    ]) {
      expect(installRoots(join(claudeDir, rel), home)).toEqual([claudeDir]);
    }
    expect(
      installRoots(join(home, '.local/share/versions/bundles/id1/claude.app/Contents/MacOS/claude'), home),
    ).toEqual([join(home, '.local/share/versions')]);
    const corpHome = join(home, 'corp.app/home');
    expect(
      installRoots(join(corpHome, '.local/share/claude/versions/bundles/id1/claude.app/Contents/MacOS/claude'), corpHome),
    ).toEqual([join(corpHome, '.local/share/claude')]);
    for (const p of [
      join(home, 'Applications/Claude.app/Contents/MacOS/claude'),
      join(home, 'work/mono/apps/web.app/node_modules/@anthropic-ai/claude-code/cli.js'),
      join(home, 'web.app/node_modules/@anthropic-ai/claude-code/cli.js'),
      join(home, 'work/api/versions/web.app/node_modules/@anthropic-ai/claude-code/cli.js'),
    ]) {
      expect(installRoots(p, home)).toEqual([]);
    }
  });

  it('never calls accessSync with W_OK on darwin for app bundle paths, symlinks into them, or mountPointAncestors', () => {
    const home = scratch('tc-darwin-');
    const layout = buildBundle(home);
    const root = scratch('tc-org2-');

    withPlatform('darwin', () => {
      accessCalls.length = 0;
      for (const p of [layout.bin, layout.bundle, layout.verLink, layout.binLink]) expect(roleWritable(p)).toBe(true);
      expect(mountPointAncestors([layout.bin], { home, roots: [] })).toEqual(
        expect.arrayContaining([join(home, '.local/share'), layout.claudeDir, layout.bundle]),
      );
      expect(
        operatorMountPoints({ home, env: { MONOMIND_CLAUDE_PATH: layout.binLink }, orgRoot: root, cwd: root }),
      ).toContain(layout.bundle);
      expect(
        accessCalls.filter(
          (c) =>
            c.mode === constants.W_OK &&
            (hasBundleSegment(c.path) || c.path === layout.binLink || c.path === layout.verLink),
        ),
      ).toEqual([]);

      accessCalls.length = 0;
      expect(roleWritable(layout.claudeDir)).toBe(true);
      expect(accessCalls.some((c) => c.path === layout.claudeDir && c.mode === constants.W_OK)).toBe(true);
    });
  });

  it('keeps accessSync(W_OK) on non-darwin platforms for bundle-like paths', () => {
    const home = scratch('tc-linux-');
    const layout = buildBundle(home);
    withPlatform('linux', () => {
      accessCalls.length = 0;
      expect(roleWritable(layout.bin)).toBe(true);
      expect(accessCalls.some((c) => c.path === layout.bin && c.mode === constants.W_OK)).toBe(true);
    });
  });
});

describe('full-list parity: plain, bundle, corp.app home, web.app root, apps/web.app', () => {
  it('plain layout vs bundle layout produce identical full toolchain, protected and mount-point lists', () => {
    const plainHome = scratch('tc-p1-');
    const bundleHome = scratch('tc-p2-');
    const plainRoot = scratch('tc-pr1-');
    const bundleRoot = scratch('tc-pr2-');
    buildPlain(plainHome);
    buildBundle(bundleHome);

    withPlatform('darwin', () => {
      const a = collectLists(plainHome, { PATH: join(plainHome, '.local/bin') }, plainRoot);
      const b = collectLists(bundleHome, { PATH: join(bundleHome, '.local/bin') }, bundleRoot);
      const rA: Array<[string, string]> = [[plainRoot, '<ROOT>'], [plainHome, '<HOME>']];
      const rB: Array<[string, string]> = [[bundleRoot, '<ROOT>'], [bundleHome, '<HOME>']];
      expectListsEqual(a, rA, b, rB);
      expect(normAll(b.tc, rB)).toEqual(['<HOME>/.local/bin', '<HOME>/.local/share/claude']);
    });
  });

  it('home below corp.app matches a normal home across all three lists for both plain and bundle layouts', () => {
    const outer = scratch('tc-corp-');
    const normalHome = join(outer, 'normal/home');
    const corpPlain = join(outer, 'corp.app/plain');
    const corpBundle = join(outer, 'corp.app/bundle');
    const root = scratch('tc-corpr-');
    for (const h of [normalHome, corpPlain, corpBundle]) mkdirSync(h, { recursive: true });
    buildPlain(normalHome);
    buildPlain(corpPlain);
    buildBundle(corpBundle);

    withPlatform('darwin', () => {
      const ref = collectLists(normalHome, { PATH: join(normalHome, '.local/bin') }, root);
      for (const h of [corpPlain, corpBundle]) {
        const got = collectLists(h, { PATH: join(h, '.local/bin') }, root);
        expectListsEqual(ref, [[normalHome, '<HOME>']], got, [[h, '<HOME>']]);
      }
    });
  });

  it('org root web.app matches a non-.app org root across all three lists and keeps cli.js protected', () => {
    const home = scratch('tc-webapp-');
    const setup = (name: string) => {
      const orgRoot = join(home, name);
      const cli = join(orgRoot, 'node_modules/@anthropic-ai/claude-code/cli.js');
      const binDir = join(orgRoot, 'node_modules/.bin');
      exe(cli);
      link(cli, join(binDir, 'claude'));
      return { orgRoot, cli, env: { PATH: binDir } };
    };
    const plain = setup('web-plain');
    const app = setup('web.app');

    withPlatform('darwin', () => {
      const a = collectLists(home, plain.env, plain.orgRoot);
      const b = collectLists(home, app.env, app.orgRoot);
      expectListsEqual(a, [[plain.orgRoot, '<ROOT>']], b, [[app.orgRoot, '<ROOT>']]);
      expect(b.prot).toContain(app.cli);
      expect(b.prot).not.toContain(app.orgRoot);
    });
  });

  it('org root with apps/web.app matches apps/web-plain across all three lists and leaves src/index.ts writable', () => {
    const home = scratch('tc-mono-');
    const setup = (rootName: string, appName: string) => {
      const orgRoot = join(home, 'work', rootName);
      const appDir = join(orgRoot, 'apps', appName);
      const cli = join(appDir, 'node_modules/@anthropic-ai/claude-code/cli.js');
      const binDir = join(appDir, 'node_modules/.bin');
      const srcFile = join(appDir, 'src/index.ts');
      exe(cli);
      link(cli, join(binDir, 'claude'));
      mkdirSync(dirname(srcFile), { recursive: true });
      writeFileSync(srcFile, 'export const ok = true;\n');
      return { orgRoot, appDir, cli, srcFile, env: { PATH: binDir } };
    };
    const plain = setup('mono-plain', 'web-plain');
    const app = setup('mono-app', 'web.app');

    withPlatform('darwin', () => {
      const a = collectLists(home, plain.env, plain.orgRoot);
      const b = collectLists(home, app.env, app.orgRoot);
      expectListsEqual(a, [[plain.appDir, '<APP>'], [plain.orgRoot, '<ROOT>']], b, [
        [app.appDir, '<APP>'],
        [app.orgRoot, '<ROOT>'],
      ]);
      expect(b.prot).toContain(app.cli);
      expect(b.prot).not.toContain(app.appDir);
      expect(
        isOperatorProtected(realPath(app.srcFile), { home, env: app.env, orgRoot: app.orgRoot, cwd: app.orgRoot }, realPath),
      ).toBeUndefined();
    });
  });
});

describe('app-bundle stat-based write checks (cross-platform via injectable probe)', () => {
  const bundleBin = '/fake/claude.app/Contents/MacOS/claude';

  it('detects .app components case-insensitively and through resolved links', () => {
    expect(appBundleRoot('/a/Claude.APP/Contents/MacOS/claude')).toBe('/a/Claude.APP');
    expect(appBundleRoot('/a/outer.app/inner.app/bin')).toBe('/a/outer.app/inner.app');
    expect(appBundleRoot('/a/foo.app.bak/bin/claude')).toBeUndefined();
    expect(isAppBundlePath('/a/bin/claude', () => bundleBin)).toBe(true);
    expect(isAppBundlePath('/a/bin/claude', () => '/a/versions/2.1.226')).toBe(false);
  });

  it('treats owner files as writable regardless of mode, checks group/other for others, and honours immutable flags', () => {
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

    expect(check({ uid: 501, gid: 20, mode: 0o755 })).toBe(true);
    expect(check({ uid: 501, gid: 20, mode: 0o555 })).toBe(true);
    expect(check({ uid: 501, gid: 20, mode: 0o444 })).toBe(true);
    expect(check({ uid: 0, gid: 20, mode: 0o775 })).toBe(true);
    expect(check({ uid: 0, gid: 80, mode: 0o775 })).toBe(true);
    expect(check({ uid: 0, gid: 80, mode: 0o755 })).toBe(false);
    expect(check({ uid: 0, gid: 0, mode: 0o775 })).toBe(false);
    expect(check({ uid: 0, gid: 0, mode: 0o757 })).toBe(true);
    expect(check({ uid: 0, gid: 0, mode: 0o755 })).toBe(false);
    expect(check({ uid: 501, gid: 20, mode: 0o555 }, { uid: 0 })).toBe(true);
    expect(check({ uid: 501, gid: 20, mode: 0o755, flags: 0x0002 })).toBe(false);
    expect(check({ uid: 0, gid: 0, mode: 0o755, flags: 0x20000 }, { uid: 0 })).toBe(false);
    expect(check({ uid: 0, gid: 0, mode: 0o755 }, { uid: undefined })).toBe(true);
    expect(check({ uid: 0, gid: 80, mode: 0o775 }, { groups: undefined })).toBe(true);
    expect(check({ uid: 0, gid: 80, mode: 0o755 }, { groups: undefined })).toBe(false);
    expect(access).not.toHaveBeenCalled();
  });

  it('handles stat errors safely and returns false when bundle binary and parent are root 0o755', () => {
    const enoent = Object.assign(new Error('missing'), { code: 'ENOENT' });
    const eio = Object.assign(new Error('io'), { code: 'EIO' });
    expect(canWriteFromStat(bundleBin, { statSync: () => { throw enoent; } })).toBe(false);
    expect(
      canWriteFromStat(bundleBin, {
        statSync: () => { throw eio; },
        lstatSync: () => ({ uid: 501, gid: 20, mode: 0o755 }),
      }),
    ).toBe(true);
    const access = vi.fn();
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
