/**
 * Release base (#855): previousTag() must skip a tag whose version never
 * reached npm. v2.29.5 was tagged, its publish failed, and the next release
 * diffed against it, leaving five unpublished siblings out of the release set.
 *
 * The registry lookup is injected (or pointed at a closed port), so this runs
 * offline, against scratch git repos.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  npmPublishedVersions,
  previousTag,
  // @ts-expect-error plain .mjs script without types
} from '../../scripts/release-packages.mjs';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

const temps: string[] = [];
afterEach(() => {
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A repo with one commit per entry, tagged with it; null leaves it untagged. */
function scratchRepo(tags: (string | null)[]): string {
  // realpath: the script's run-as-main check compares real paths (macOS tmpdir is a symlink).
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'previous-tag-')));
  temps.push(root);
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], {
      cwd: root,
      stdio: 'pipe',
    });
  git('init', '--quiet');
  for (const tag of tags) {
    git('-c', 'commit.gpgsign=false', 'commit', '--quiet', '--allow-empty', '-m', tag ?? 'head');
    if (tag) git('-c', 'tag.gpgsign=false', 'tag', '--no-sign', tag);
  }
  return root;
}

const published =
  (...versions: string[]) =>
  () =>
    new Set(versions);

describe('previousTag (#855)', () => {
  it('skips a tag whose version was never published', () => {
    const root = scratchRepo(['v2.29.4', 'v2.29.5', null]);
    expect(previousTag({ root, fetchPublished: published('2.29.4') })).toBe('v2.29.4');
  });

  it('takes the newest tag when it was published', () => {
    const root = scratchRepo(['v2.29.4', 'v2.29.5', null]);
    expect(previousTag({ root, fetchPublished: published('2.29.4', '2.29.5') })).toBe('v2.29.5');
  });

  it('skips the tag on HEAD even though it is published', () => {
    const root = scratchRepo(['v1.0.0', 'v1.0.1']);
    expect(previousTag({ root, fetchPublished: published('1.0.0', '1.0.1') })).toBe('v1.0.0');
  });

  it('returns null when no earlier tag was published', () => {
    const root = scratchRepo(['v1.0.0', null]);
    expect(previousTag({ root, fetchPublished: published('0.9.0') })).toBeNull();
  });

  it('does not ask the registry when there is no candidate tag', () => {
    const root = scratchRepo(['v1.0.0']);
    const fetchPublished = () => {
      throw new Error('should not query npm');
    };
    expect(previousTag({ root, fetchPublished })).toBeNull();
  });

  it('fails rather than guess when the registry lookup fails', () => {
    const root = scratchRepo(['v1.0.0', null]);
    const fetchPublished = () => {
      throw new Error('registry down');
    };
    expect(() => previousTag({ root, fetchPublished })).toThrow('registry down');
  });
});

describe('npmPublishedVersions', () => {
  it('reads the umbrella versions npm reports', () => {
    const calls: string[][] = [];
    const exec = (_cmd: string, args: string[]) => {
      calls.push(args);
      return '["2.29.4","2.29.6"]';
    };
    expect(npmPublishedVersions('monomind', exec)).toEqual(new Set(['2.29.4', '2.29.6']));
    expect(calls).toEqual([['view', 'monomind', 'versions', '--json']]);
  });

  it('accepts the bare string npm prints for a single version', () => {
    expect(npmPublishedVersions('monomind', () => '"1.0.0"')).toEqual(new Set(['1.0.0']));
  });

  it.each([
    ['the network is down', 'ECONNREFUSED'],
    ['the package answers 404', 'E404'],
  ])('throws when %s, naming the --base way out', (_why, code) => {
    const exec = () => {
      throw Object.assign(new Error('npm failed'), { stderr: `npm error code ${code}` });
    };
    expect(() => npmPublishedVersions('monomind', exec)).toThrow(/npm registry.*--base/s);
  });

  it('throws on an empty answer instead of treating nothing as published', () => {
    expect(() => npmPublishedVersions('monomind', () => '')).toThrow(/npm registry/);
  });
});

describe('release-packages.mjs with an unreachable registry', () => {
  const runIn = (root: string, args: string[]) => {
    mkdirSync(join(root, 'scripts'));
    mkdirSync(join(root, 'packages'));
    const script = join(root, 'scripts', 'release-packages.mjs');
    copyFileSync(join(REPO_ROOT, 'scripts', 'release-packages.mjs'), script);
    writeFileSync(join(root, 'package.json'), '{"name":"monomind","version":"1.0.1"}');
    return spawnSync(process.execPath, [script, ...args], {
      encoding: 'utf8',
      env: {
        ...process.env,
        npm_config_registry: 'http://127.0.0.1:9/',
        npm_config_fetch_retries: '0',
      },
    });
  };

  it('exits 1 with the reason and no package list', () => {
    const res = runIn(scratchRepo(['v1.0.0', null]), ['--json']);
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(/npm registry/);
    expect(res.stderr).toContain('--base');
    expect(res.stdout).toBe('');
  });

  it('still works offline with an explicit --base', () => {
    const res = runIn(scratchRepo(['v1.0.0', null]), ['--base', 'v1.0.0', '--json']);
    expect(res.status).toBe(0);
    expect(JSON.parse(res.stdout)).toEqual([
      { name: 'monomind', dir: '.', version: '1.0.1', previous: null },
    ]);
  });
});
