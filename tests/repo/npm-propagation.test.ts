/**
 * Propagation wait (#856): npm took over 10 minutes to serve a version the
 * release run had just published, and the pin check gave up after ~8.5. A
 * version published by this run gets a long wait; every other absent pin keeps
 * the short one, so a real failure still fails.
 *
 * The registry and the clock are injected: nothing here sleeps or goes online,
 * except two CLI cases that pay one 5s retry against a fake `npm`.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import {
  JUST_PUBLISHED_BACKOFF,
  parseJustPublished,
  STANDARD_BACKOFF,
  waitForVersions,
  // @ts-expect-error plain .mjs script without types
} from '../../scripts/npm-propagation.mjs';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const MINUTE = 60;
const total = (backoff: number[]) => backoff.reduce((a, b) => a + b, 0);

type Pin = { name: string; version: string };
const cli: Pin = { name: '@monoes/monomindcli', version: '2.29.6' };
const graph: Pin = { name: '@monoes/monograph', version: '2.25.11' };
const key = (p: Pin) => `${p.name}@${p.version}`;

/** A registry that starts serving each version at the given second (or never). */
function fakeRegistry(servedAt: Record<string, number>) {
  let now = 0;
  return {
    elapsed: () => now,
    sleep: (s: number) => {
      now += s;
    },
    fetchVersions: (name: string) =>
      new Set(
        Object.entries(servedAt)
          .filter(([k, at]) => k.startsWith(`${name}@`) && now >= at)
          .map(([k]) => k.slice(name.length + 1)),
      ),
  };
}

const wait = (pins: Pin[], reg: ReturnType<typeof fakeRegistry>, justPublished: Pin[] = []) =>
  waitForVersions({
    pins,
    justPublished: new Set(justPublished.map(key)),
    fetchVersions: reg.fetchVersions,
    sleep: reg.sleep,
    log: () => {},
  });

describe('wait budgets', () => {
  it('gives a just-published version 20-30 minutes and others under 10', () => {
    expect(total(JUST_PUBLISHED_BACKOFF)).toBeGreaterThanOrEqual(20 * MINUTE);
    expect(total(JUST_PUBLISHED_BACKOFF)).toBeLessThanOrEqual(30 * MINUTE);
    expect(total(STANDARD_BACKOFF)).toBeLessThan(10 * MINUTE);
  });
});

describe('waitForVersions', () => {
  it('answers at once when the version is already served', () => {
    const reg = fakeRegistry({ [key(cli)]: 0 });
    expect(wait([cli], reg)).toEqual({ missing: [], unreachable: [] });
    expect(reg.elapsed()).toBe(0);
  });

  it('waits past 20 minutes for a version this run published', () => {
    const reg = fakeRegistry({ [key(cli)]: 21 * MINUTE });
    expect(wait([cli], reg, [cli])).toEqual({ missing: [], unreachable: [] });
  });

  it('gives up on a just-published version that never appears, within the budget', () => {
    const reg = fakeRegistry({});
    expect(wait([cli], reg, [cli]).missing).toEqual([cli]);
    expect(reg.elapsed()).toBe(total(JUST_PUBLISHED_BACKOFF));
  });

  it('keeps the short wait for a version this run did not publish', () => {
    const reg = fakeRegistry({ [key(cli)]: 21 * MINUTE });
    expect(wait([cli], reg).missing).toEqual([cli]);
    expect(reg.elapsed()).toBe(total(STANDARD_BACKOFF));
  });

  it('does not extend the wait for another version of a just-published package', () => {
    const reg = fakeRegistry({});
    wait([cli], reg, [{ ...cli, version: '2.29.5' }]);
    expect(reg.elapsed()).toBe(total(STANDARD_BACKOFF));
  });

  it('fails as soon as a pin that was not just published runs out, not 26 minutes later', () => {
    const reg = fakeRegistry({});
    expect(wait([cli, graph], reg, [cli]).missing).toEqual([graph]);
    expect(reg.elapsed()).toBe(total(STANDARD_BACKOFF));
  });

  it('shares one budget across pins, so the job timeout bounds the whole check', () => {
    const reg = fakeRegistry({});
    expect(wait([cli, graph], reg, [cli, graph]).missing).toEqual([cli, graph]);
    expect(reg.elapsed()).toBe(total(JUST_PUBLISHED_BACKOFF));
  });

  it('reports an unreachable registry separately from an absent version', () => {
    const reg = fakeRegistry({});
    const result = wait([cli], { ...reg, fetchVersions: () => false as never });
    expect(result).toEqual({ missing: [], unreachable: [cli] });
  });

  it('treats a package not on the registry at all as absent and keeps retrying', () => {
    let calls = 0;
    const reg = fakeRegistry({});
    const fetchVersions = () => (++calls < 3 ? (null as never) : new Set([cli.version]));
    expect(wait([cli], { ...reg, fetchVersions })).toEqual({ missing: [], unreachable: [] });
    expect(calls).toBe(3);
  });
});

describe('parseJustPublished', () => {
  it('reads the space-separated list the workflow builds', () => {
    expect(parseJustPublished(` ${key(graph)} ${key(cli)}`)).toEqual(
      new Set([key(graph), key(cli)]),
    );
    expect(parseJustPublished(undefined)).toEqual(new Set());
  });
});

const temps: string[] = [];
afterEach(() => {
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
});
function fakeBin(commands: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'npm-propagation-'));
  temps.push(dir);
  for (const [name, body] of Object.entries(commands)) {
    writeFileSync(join(dir, name), `#!/usr/bin/env bash\n${body}\n`);
    chmodSync(join(dir, name), 0o755);
  }
  return dir;
}

describe.skipIf(process.platform === 'win32')('check-published-pins.mjs', () => {
  const version = (dir: string) =>
    JSON.parse(readFileSync(join(REPO_ROOT, dir, 'package.json'), 'utf8')).version as string;

  /** The umbrella's check against an npm that serves the CLI pin on the 2nd ask. */
  const runUmbrellaCheck = (justPublished: string) => {
    const v = version('packages/@monomind/cli');
    const bin = fakeBin({
      npm: `if [ -e "$0.asked" ]; then echo '["${v}"]'; else touch "$0.asked"; echo '[]'; fi`,
    });
    return execFileSync('node', [join(REPO_ROOT, 'scripts', 'check-published-pins.mjs'), '.'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${bin}${delimiter}${process.env.PATH}`,
        MONOMIND_ALLOW_UNPUBLISHED_PINS: '',
        MONOMIND_JUST_PUBLISHED: justPublished,
      },
    });
  };

  it('announces the long wait for a pin named in MONOMIND_JUST_PUBLISHED', () => {
    const out = runUmbrellaCheck(`@monoes/monomindcli@${version('packages/@monomind/cli')}`);
    expect(out).toContain('waiting up to 26m');
    expect(out).toContain('resolvable on npm');
  });

  it('announces the short wait otherwise', () => {
    const out = runUmbrellaCheck('');
    expect(out).toContain('waiting up to 8m');
    expect(out).toContain('resolvable on npm');
  });
});

describe('release.yml', () => {
  const job = parse(readFileSync(join(REPO_ROOT, '.github/workflows/release.yml'), 'utf8')).jobs
    .release;
  const publishScript: string = job.steps.find((s: { name?: string }) => s.name === 'Publish').run;

  it('leaves room for both pin checks to wait in full after build and tests', () => {
    // The CLI check and the umbrella check run one after the other; ~15m precede them.
    const worst = 2 * (total(JUST_PUBLISHED_BACKOFF) / MINUTE) + 15;
    expect(job['timeout-minutes']).toBeGreaterThanOrEqual(worst + 10);
  });

  /** Runs the Publish step with fake npm and pnpm; returns what each publish saw. */
  function runPublishStep(publish: 'true' | 'false', pnpmExit = 0) {
    const root = mkdtempSync(join(tmpdir(), 'release-publish-'));
    temps.push(root);
    const packages = ['skipped', 'graph', 'cli'].map((name) => ({
      name,
      dir: '.',
      version: '1.0.0',
    }));
    writeFileSync(join(root, 'packages.json'), JSON.stringify(packages));
    const bin = fakeBin({
      npm: '[ "$2" = "skipped@1.0.0" ]',
      pnpm: `echo "[\${MONOMIND_JUST_PUBLISHED-}]" >> "${root}/seen"; exit ${pnpmExit}`,
    });
    const res = spawnSync('bash', ['-e', '-c', publishScript], {
      cwd: root,
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${bin}${delimiter}${process.env.PATH}`,
        PUBLISH: publish,
        RUNNER_TEMP: root,
        MONOMIND_JUST_PUBLISHED: '',
      },
    });
    const seen = readFileSync(join(root, 'seen'), 'utf8').trim().split('\n');
    return { status: res.status, seen: seen.map((l) => l.slice(1, -1).trim()) };
  }

  describe.skipIf(process.platform === 'win32')('Publish step', () => {
    it('tells later publishes which versions this run published, not the skipped ones', () => {
      expect(runPublishStep('true')).toEqual({ status: 0, seen: ['', 'graph@1.0.0'] });
    });

    it('records nothing in a dry run, where nothing will ever appear on npm', () => {
      expect(runPublishStep('false')).toEqual({ status: 0, seen: ['', ''] });
    });

    it('still stops at the first failed publish', () => {
      expect(runPublishStep('true', 1)).toEqual({ status: 1, seen: [''] });
    });
  });
});
