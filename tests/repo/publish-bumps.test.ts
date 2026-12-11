/**
 * Monorepo-wide guard: a publishable package whose shipped code changed must
 * have a version bump before the next release.
 *
 * ## The failure this pins
 *
 * 2.11.4 shipped a monograph fix that no user could get. The fix was merged,
 * tagged and present in `packages/@monomind/monograph`, but that package kept
 * version 1.6.4 — the version already on npm from five days earlier. Only the
 * CLI and the umbrella were bumped and published.
 *
 * Every sibling is pinned as `workspace:*`, which pnpm rewrites at pack time
 * to the version the package declares. Unchanged, it resolves to the tarball
 * already on npm, so the published CLI depends on the OLD build. Nothing looks
 * wrong: CI is green, the tag holds the commit, `npm view` shows the release.
 * The installed tree simply has no trace of the fix.
 *
 * Running it here, not only at prepublishOnly, is the point: by the time a
 * release is being published the mistake has already been made, and the cost
 * of finding out is a whole extra release cycle.
 */

import { execFileSync, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
// @ts-expect-error — plain .mjs build script, no types
import { formatStaleEntry } from '../../scripts/check-package-bumps.mjs';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

describe('publishable packages are bumped when their shipped code changes', () => {
  // reason: on pull requests CI sets MONOMIND_ALLOW_STALE_PACKAGES=1 (job env in tests.yml); the bump guard is a publish-time check that pushes to main and release.yml still enforce.
  it.skipIf(process.env.MONOMIND_ALLOW_STALE_PACKAGES === '1')(
    'scripts/check-package-bumps.mjs exits 0',
    () => {
      expect(() => {
        execFileSync('node', [join(REPO_ROOT, 'scripts', 'check-package-bumps.mjs')], {
          cwd: REPO_ROOT,
          stdio: 'pipe',
          env: { ...process.env, MONOMIND_ALLOW_STALE_PACKAGES: '' },
        });
      }).not.toThrow();
    },
  );

  it('the escape hatch is honoured, so a deliberate no-op release is not blocked', () => {
    const out = execFileSync('node', [join(REPO_ROOT, 'scripts', 'check-package-bumps.mjs')], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      env: { ...process.env, MONOMIND_ALLOW_STALE_PACKAGES: '1' },
    });
    expect(out).toContain('skipped');
  });
});

/**
 * The guard's verdict was right; its explanation was not. It said
 *
 *     @monoes/monobrowse is still 1.0.20, which is already on npm, but has
 *     1 commit(s) to shipped files since that version was set
 *
 * and the "already on npm" clause was invented: nothing in this script
 * contacts the registry. The first time it mattered the claim was false —
 * 1.0.20 had never been published, npm was on 1.0.19 — which sent the reader
 * chasing a publish that had not happened. The rule is unchanged; the message
 * now states only what the script can see from git.
 */
describe('the stale-package message states what the guard actually knows', () => {
  const entry = {
    pkg: { name: '@monoes/monobrowse', version: '1.0.20', dir: 'packages/@monoes/monobrowse' },
    since: '89b25c2ca1959d95f6e03d31f4e234adbf8e6b46',
    changes: ['1c32948b7 fix(monobrowse): a shipped change'],
  };

  it('names the declared version, the commit that set it, and the commits since', () => {
    const msg = formatStaleEntry(entry);

    expect(msg).toContain('@monoes/monobrowse declares 1.0.20 (set in 89b25c2ca)');
    expect(msg).toContain('1 commit(s)');
    expect(msg).toContain('1c32948b7 fix(monobrowse): a shipped change');
  });

  it('says the publication status is unknown instead of asserting it', () => {
    const msg = formatStaleEntry(entry);

    // THE BUG: this clause was printed unconditionally, without ever asking npm.
    expect(msg).not.toContain('already on npm');
    expect(msg).toContain('Whether 1.0.20 is on npm is not checked here');
    expect(msg).toContain('may be published already or not at all');
  });

  it('is unknown because the guard makes no registry call — and must not start', () => {
    // If this ever fails, the message may state the publication status for
    // real; until then "unknown" is the only honest wording. A check that
    // blocks a build stays offline: a flaky registry must not fail a publish.
    const src = readFileSync(join(REPO_ROOT, 'scripts', 'check-package-bumps.mjs'), 'utf8');
    const code = src.slice(src.indexOf('*/') + 2); // skip the header comment

    expect(code).not.toMatch(/npm\s+view|registry\.npmjs|fetch\(|https?:\/\//);
  });
});

/**
 * `git log -S` shows no diff for a merge commit, so a version SET by a merge (a conflict resolution
 * that picks a new number) was found nowhere and the package was skipped: monograph 2.25.34 went
 * unchecked, along with everything merged after it.
 */
describe('merge commits are checked like any other commit', () => {
  // @ts-expect-error — plain .mjs build script, no types
  const mod = import('../../scripts/check-package-bumps.mjs');
  const DIR = 'packages/@x/a';
  const git = (cwd: string, ...a: string[]) =>
    execFileSync(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@e.invalid', '-c', 'commit.gpgsign=false', ...a],
      { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    ).trim();
  const write = (root: string, rel: string, text: string) => {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  };
  /** Writes `files` (paths inside the package; `version` rewrites the manifest) and commits. */
  type Change = { version?: string; extra?: object; files?: Record<string, string> };
  const apply = (root: string, { version, extra, files = {} }: Change) => {
    if (version)
      write(
        root,
        `${DIR}/package.json`,
        `${JSON.stringify({ name: '@x/a', version, ...extra }, null, 2)}\n`,
      );
    for (const [rel, text] of Object.entries(files)) write(root, `${DIR}/${rel}`, text);
    git(root, 'add', '-A');
  };
  const commit = (root: string, msg: string, change: Change) => {
    apply(root, change);
    git(root, 'commit', '-q', '--allow-empty', '-m', msg);
    return git(root, 'rev-parse', 'HEAD');
  };
  /** A real merge commit of `branch`; `resolve` is what the merger wrote before committing. */
  const merge = (root: string, branch: string, resolve: Change = {}) => {
    try {
      git(root, 'merge', '--no-ff', '--no-commit', branch);
    } catch {
      /* conflicts: `resolve` settles them */
    }
    apply(root, resolve);
    git(root, 'commit', '-q', '--allow-empty', '-m', `merge ${branch}`);
    return git(root, 'rev-parse', 'HEAD');
  };
  const onBranch = (root: string, name: string, work: () => void) => {
    git(root, 'checkout', '-q', '-b', name);
    work();
    git(root, 'checkout', '-q', 'main');
  };
  function repo() {
    const root = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'bump-merge-'));
    git(root, 'init', '-q', '-b', 'main');
    commit(root, 'init', {
      version: '1.0.0',
      files: { 'src/a.js': 'a1\n', 'src/b.js': 'b1\n' },
    });
    return root;
  }
  const stale = async (root: string) => (await mod).stalePackages(root);
  /** main and a branch each bump to a different version; the merge settles on 1.0.3. */
  const versionSetByMerge = (root: string) => {
    onBranch(root, 'side', () =>
      commit(root, 'side bump', { version: '1.0.2', files: { 'src/b.js': 'b2\n' } }),
    );
    commit(root, 'main bump', { version: '1.0.1', files: { 'src/a.js': 'a2\n' } });
    return merge(root, 'side', { version: '1.0.3' });
  };

  it('the script exits 1 on a change after a merge that set the version', () => {
    const root = repo();
    versionSetByMerge(root);
    commit(root, 'fix(a): later', { files: { 'src/a.js': 'a3\n' } });
    mkdirSync(join(root, 'scripts'));
    const script = join(root, 'scripts', 'check-package-bumps.mjs');
    copyFileSync(join(REPO_ROOT, 'scripts', 'check-package-bumps.mjs'), script);
    const res = spawnSync(process.execPath, [realpathSync(script)], {
      encoding: 'utf8',
      env: { ...process.env, MONOMIND_ALLOW_STALE_PACKAGES: '' },
    });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('@x/a declares 1.0.3');
  });

  it('flags a shipped change made after a merge that set the version', async () => {
    const root = repo();
    const set = versionSetByMerge(root);
    commit(root, 'fix(a): later', { files: { 'src/a.js': 'a3\n' } });
    const found = await stale(root);
    expect(found).toHaveLength(1);
    expect(found[0].since).toBe(set);
    expect(found[0].changes.join('\n')).toContain('fix(a): later');
  });

  it('accepts a version set by a merge when nothing shipped changed after it', async () => {
    const root = repo();
    versionSetByMerge(root);
    expect(await stale(root)).toEqual([]);
  });

  it('flags a branch without a bump merged after a merge that set the version', async () => {
    const root = repo();
    onBranch(root, 'late', () =>
      commit(root, 'fix(a): unbumped', { files: { 'src/c.js': 'c\n' } }),
    );
    versionSetByMerge(root);
    merge(root, 'late');
    const found = await stale(root);
    expect(found).toHaveLength(1);
    expect(found[0].changes.join('\n')).toContain('fix(a): unbumped');
  });

  it('flags a conflict resolution that changes a shipped file and keeps the version', async () => {
    const root = repo();
    onBranch(root, 'side', () => commit(root, 'docs: side', { files: { 'README.md': 'x\n' } }));
    const set = commit(root, 'main bump', { version: '1.0.1' });
    const merged = merge(root, 'side', { files: { 'src/a.js': 'written in the merge\n' } });
    const found = await stale(root);
    expect(found).toHaveLength(1);
    expect(found[0].since).toBe(set);
    expect(found[0].changes.join('\n')).toContain(merged.slice(0, 7));
    expect(found[0].files).toEqual([`${DIR}/src/a.js`]);
  });

  it('flags a merge that discards the version-setting side, and names the files', async () => {
    const root = repo();
    onBranch(root, 'old', () => commit(root, 'docs: old', { files: { 'README.md': 'x\n' } }));
    commit(root, 'main bump', { version: '1.0.1', files: { 'src/a.js': 'a2\n' } });
    merge(root, 'old', { files: { 'src/a.js': 'a1\n' } });
    const found = await stale(root);
    expect(found).toHaveLength(1);
    expect(found[0].files).toEqual([`${DIR}/src/a.js`]);
  });

  it('flags two branches that set the same version around different changes', async () => {
    const root = repo();
    onBranch(root, 'side', () =>
      commit(root, 'side bump', { version: '1.0.1', files: { 'src/b.js': 'b2\n' } }),
    );
    commit(root, 'main bump', { version: '1.0.1', files: { 'src/a.js': 'a2\n' } });
    merge(root, 'side');
    expect(await stale(root)).toHaveLength(1);
  });

  it('accepts a bumped branch merged into a main that changed nothing it ships', async () => {
    const root = repo();
    onBranch(root, 'side', () => {
      commit(root, 'fix(a): on branch', { files: { 'src/a.js': 'a2\n' } });
      commit(root, 'chore: bump', { version: '1.0.1' });
    });
    commit(root, 'docs: main', { files: { 'README.md': 'main\n' } });
    merge(root, 'side');
    expect(await stale(root)).toEqual([]);
  });

  it('accepts a branch of tests and docs merged after the bump', async () => {
    const root = repo();
    onBranch(root, 'side', () =>
      commit(root, 'test: more', {
        files: { '__tests__/a.test.ts': 't\n', 'src/x/a.test.ts': 't\n', 'README.md': 'r\n' },
      }),
    );
    commit(root, 'chore: bump', { version: '1.0.1' });
    merge(root, 'side');
    expect(await stale(root)).toEqual([]);
  });

  it('ignores package-lock.json, which npm never packs', async () => {
    const root = repo();
    commit(root, 'chore: bump', { version: '1.0.1' });
    commit(root, 'chore: lockfile', { files: { 'package-lock.json': '{}\n' } });
    expect(await stale(root)).toEqual([]);
  });

  it('accepts a change that was reverted: the shipped files are what the version declared', async () => {
    const root = repo();
    commit(root, 'chore: bump', { version: '1.0.1' });
    commit(root, 'feat: try', { files: { 'src/a.js': 'a2\n' } });
    commit(root, 'revert: try', { files: { 'src/a.js': 'a1\n' } });
    expect(await stale(root)).toEqual([]);
  });

  it('ignores a manifest edit no consumer sees, and flags one a consumer resolves', async () => {
    const root = repo();
    commit(root, 'chore: bump', { version: '1.0.1' });
    commit(root, 'chore: scripts', { version: '1.0.1', extra: { scripts: { t: 'x' } } });
    expect(await stale(root)).toEqual([]);
    commit(root, 'feat: dep', { version: '1.0.1', extra: { dependencies: { z: '1.0.0' } } });
    expect(await stale(root)).toHaveLength(1);
  });

  it('skips a version that is not committed yet', async () => {
    const root = repo();
    write(root, `${DIR}/package.json`, '{"name":"@x/a","version":"1.0.1"}\n');
    expect(await stale(root)).toEqual([]);
  });
});

/**
 * Release 2.24.0 (#636) published eight sub-packages at 2.24.0 although each has its own semver line
 * (monofence-ai 1.0.7, monobrowse 1.0.30, ...): the release PREP brief said "bump every publishable
 * package.json" and the guard above only asks that a version MOVED, so a forced jump passed every gate and
 * cannot be unpublished. A sub-package whose MAJOR version rises since the last release tag must have a
 * breaking commit (`type(scope)!:` subject or a `BREAKING CHANGE:` footer) touching it in that range.
 */
describe('a sub-package does not jump a major version without a breaking change (#636)', () => {
  // @ts-expect-error — plain .mjs build script, no types
  const mod = import('../../scripts/check-package-bumps.mjs');
  const sh = (cwd: string, ...a: string[]) =>
    execFileSync(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@e.invalid', '-c', 'commit.gpgsign=false', ...a],
      {
        cwd,
        encoding: 'utf8',
      },
    );
  const write = (root: string, rel: string, text: string) => {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  };
  const pkg = (version: string) => `${JSON.stringify({ name: '@x/a', version }, null, 2)}\n`;
  function repo() {
    const root = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'bump-mag-'));
    sh(root, 'init', '-q', '-b', 'main');
    write(root, 'packages/@x/a/package.json', pkg('1.0.3'));
    write(root, 'packages/@x/a/src/index.js', 'export const v = 1;\n');
    sh(root, 'add', '-A');
    sh(root, 'commit', '-q', '-m', 'chore(release): publish 1.0.0');
    sh(root, 'tag', 'v1.0.0');
    return root;
  }
  const commit = (root: string, msg: string, version: string) => {
    write(root, 'packages/@x/a/package.json', pkg(version));
    write(root, 'packages/@x/a/src/index.js', `export const v = ${Math.random()};\n`);
    sh(root, 'add', '-A');
    sh(root, 'commit', '-q', '-m', msg);
  };

  it('bumpMagnitudeProblem flags only a rising major without a breaking change', async () => {
    const { bumpMagnitudeProblem } = await mod;
    expect(
      bumpMagnitudeProblem({ name: 'p', from: '1.0.30', to: '2.24.0', breaking: false }),
    ).toMatch(/p: 1\.0\.30 -> 2\.24\.0/);
    expect(
      bumpMagnitudeProblem({ name: 'p', from: '1.0.30', to: '2.24.0', breaking: true }),
    ).toBeNull();
    expect(
      bumpMagnitudeProblem({ name: 'p', from: '1.0.30', to: '1.0.31', breaking: false }),
    ).toBeNull();
    expect(
      bumpMagnitudeProblem({ name: 'p', from: '1.0.30', to: '1.1.0', breaking: false }),
    ).toBeNull();
    expect(
      bumpMagnitudeProblem({ name: 'p', from: '1.0.30', to: '1.0.30', breaking: false }),
    ).toBeNull();
  });

  it('a forced jump to the release number is found, with the tag it is measured from', async () => {
    const { majorBumpsSinceLastRelease } = await mod;
    const root = repo();
    commit(root, 'chore(release): publish 2.24.0', '2.24.0');
    const r = majorBumpsSinceLastRelease(root);
    expect(r.baseTag).toBe('v1.0.0');
    expect(r.problems).toHaveLength(1);
    expect(r.problems[0]).toContain('@x/a: 1.0.3 -> 2.24.0');
  });

  it('an ordinary patch or minor bump passes, and so does a major with a breaking commit', async () => {
    const { majorBumpsSinceLastRelease } = await mod;
    const patch = repo();
    commit(patch, 'fix(a): something', '1.0.4');
    expect(majorBumpsSinceLastRelease(patch).problems).toEqual([]);
    const breaking = repo();
    commit(breaking, 'feat(a)!: drop the old export', '2.0.0');
    expect(majorBumpsSinceLastRelease(breaking).problems).toEqual([]);
    const footer = repo();
    commit(footer, 'feat(a): new shape\n\nBREAKING CHANGE: the export is renamed', '2.0.0');
    expect(majorBumpsSinceLastRelease(footer).problems).toEqual([]);
  });

  it('without any release tag (a shallow clone) it says so and flags nothing', async () => {
    const { majorBumpsSinceLastRelease } = await mod;
    const root = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'bump-mag-'));
    sh(root, 'init', '-q', '-b', 'main');
    write(root, 'packages/@x/a/package.json', pkg('9.0.0'));
    sh(root, 'add', '-A');
    sh(root, 'commit', '-q', '-m', 'init');
    expect(majorBumpsSinceLastRelease(root)).toEqual({ baseTag: null, problems: [] });
  });

  // reason: same PR-only skip as the repo-state test above; pushes to main and release.yml still enforce the bump guard.
  it.skipIf(process.env.MONOMIND_ALLOW_STALE_PACKAGES === '1')(
    'the script on this repository still exits 0 (the sub-packages are on their 2.24.0 baseline now)',
    () => {
      expect(() =>
        execFileSync('node', [join(REPO_ROOT, 'scripts', 'check-package-bumps.mjs')], {
          cwd: REPO_ROOT,
          stdio: 'pipe',
          env: { ...process.env, MONOMIND_ALLOW_STALE_PACKAGES: '', MONOMIND_ALLOW_MAJOR_BUMP: '' },
        }),
      ).not.toThrow();
    },
  );
});
