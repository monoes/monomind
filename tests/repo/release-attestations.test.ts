/**
 * Publish guard (#797): a released package that is on npm must carry
 * dist.attestations (npm provenance), else it was published outside the
 * tag-triggered release workflow. A version this run just published is waited
 * for before it is checked. The registry lookup and the clock are injected,
 * except in one CLI case that pays one 5s retry against a fake `npm`.
 */
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  checkAttestations,
  findMissingAttestations,
  main,
  // @ts-expect-error plain .mjs script without types
} from '../../scripts/check-release-attestations.mjs';
import {
  CHECKS,
  // @ts-expect-error plain .mjs script without types
} from '../../scripts/check-versions.mjs';
import {
  JUST_PUBLISHED_BACKOFF,
  // @ts-expect-error plain .mjs script without types
} from '../../scripts/npm-propagation.mjs';

const releaseSet = [
  { name: 'monomind', version: '2.30.0' },
  { name: '@monoes/monomindcli', version: '2.30.0' },
];
const attested = { attestations: { url: 'https://registry.npmjs.org/-/npm/v1/attestations/x' } };

describe('findMissingAttestations', () => {
  it('flags a published package with no dist.attestations, naming it', () => {
    const problems = findMissingAttestations({
      releaseSet,
      getDist: (name: string) => (name === 'monomind' ? {} : attested),
    });
    expect(problems).toEqual([{ name: 'monomind', version: '2.30.0' }]);
  });

  it('passes when every published package is attested', () => {
    expect(findMissingAttestations({ releaseSet, getDist: () => attested })).toEqual([]);
  });

  it('skips packages not on npm yet (the check can run before the publish)', () => {
    expect(findMissingAttestations({ releaseSet, getDist: () => null })).toEqual([]);
  });
});

type Dist = Record<string, unknown>;
const bound = (JUST_PUBLISHED_BACKOFF as number[]).reduce((x, y) => x + y, 0);
const CLI_SPEC = '@monoes/monomindcli@2.30.0';
const cliPin = { name: '@monoes/monomindcli', version: '2.30.0' };

/** A registry that starts serving each `name@version` at the given second. */
function fakeRegistry(served: Record<string, { at: number; dist: Dist }> = {}) {
  let now = 0;
  return {
    elapsed: () => now,
    sleep: (s: number) => {
      now += s;
    },
    getDist: (name: string, version: string): Dist | null => {
      const entry = served[`${name}@${version}`];
      return entry && now >= entry.at ? entry.dist : null;
    },
  };
}

const offline = () => {
  throw new Error('offline');
};

describe('checkAttestations: versions this run just published', () => {
  const run = (reg: object, justPublished: string[], set = releaseSet) =>
    checkAttestations({
      releaseSet: set,
      justPublished: new Set(justPublished),
      log: () => {},
      ...reg,
    });
  const clean = { problems: [], missing: [], unreachable: [] };

  it('waits until npm serves it, then passes it when attested', () => {
    const reg = fakeRegistry({ [CLI_SPEC]: { at: 20 * 60, dist: attested } });
    expect(run(reg, [CLI_SPEC])).toMatchObject(clean);
    expect(reg.elapsed()).toBeGreaterThanOrEqual(20 * 60);
  });

  it('waits until npm serves it, then flags it when unattested', () => {
    const reg = fakeRegistry({ [CLI_SPEC]: { at: 60, dist: {} } });
    expect(run(reg, [CLI_SPEC])).toMatchObject({ ...clean, problems: [cliPin] });
  });

  it('reports it as missing when it is still not served at the bound', () => {
    const reg = fakeRegistry();
    expect(run(reg, [CLI_SPEC])).toMatchObject({ ...clean, missing: [cliPin] });
    expect(reg.elapsed()).toBe(bound);
  });

  it('checks it even when it is not in the computed release set', () => {
    const reg = fakeRegistry({ [CLI_SPEC]: { at: 0, dist: {} } });
    expect(run(reg, [CLI_SPEC], [])).toMatchObject({ problems: [cliPin], checked: 1 });
  });

  it('neither waits for nor flags an unserved version this run did not publish', () => {
    const reg = fakeRegistry();
    expect(run(reg, [])).toMatchObject(clean);
    expect(reg.elapsed()).toBe(0);
  });

  it('still flags the unattested versions this run did not publish', () => {
    const reg = fakeRegistry({
      [CLI_SPEC]: { at: 0, dist: attested },
      'monomind@2.30.0': { at: 0, dist: {} },
    });
    expect(run(reg, [CLI_SPEC])).toMatchObject({
      problems: [{ name: 'monomind', version: '2.30.0' }],
      checked: 2,
    });
  });

  it('retries an unreachable registry within the same bound', () => {
    let calls = 0;
    const getDist = () => (++calls < 3 ? offline() : attested);
    expect(run({ ...fakeRegistry(), getDist }, [CLI_SPEC], [])).toMatchObject(clean);
  });

  it('reports a registry that stays unreachable as unreachable', () => {
    const reg = { ...fakeRegistry(), getDist: offline };
    expect(run(reg, [CLI_SPEC])).toMatchObject({ ...clean, unreachable: [cliPin] });
  });
});

describe('main', () => {
  const runMain = (reg: object, env: Record<string, string>) => {
    const out: string[] = [];
    const push = (line: string) => out.push(line);
    // --base HEAD keeps the registry lookup of the previous tag out of the test.
    const status = main({ argv: ['--base', 'HEAD'], env, log: push, error: push, ...reg });
    return { status, text: out.join('\n') };
  };

  it('fails, naming the version and the bound, when it is never served', () => {
    const { status, text } = runMain(fakeRegistry(), { MONOMIND_JUST_PUBLISHED: ` ${CLI_SPEC}` });
    expect(status).toBe(1);
    expect(text).toContain('still not served by npm after about 26 minutes');
    expect(text).toContain(CLI_SPEC);
    expect(text).toContain('re-run');
    expect(text).not.toContain('attestation check ok');
  });

  it('fails with the registry message when npm cannot be reached', () => {
    const reg = { ...fakeRegistry(), getDist: offline };
    const { status, text } = runMain(reg, { MONOMIND_JUST_PUBLISHED: CLI_SPEC });
    expect(status).toBe(1);
    expect(text).toContain('could not reach the npm registry');
    expect(text).toContain(CLI_SPEC);
  });

  it('passes once the version is served with provenance', () => {
    const reg = fakeRegistry({ [CLI_SPEC]: { at: 60, dist: attested } });
    const { status, text } = runMain(reg, { MONOMIND_JUST_PUBLISHED: CLI_SPEC });
    expect(status).toBe(0);
    expect(text).toContain('attestation check ok');
  });

  it('keeps the escape hatch', () => {
    const env = { MONOMIND_JUST_PUBLISHED: CLI_SPEC, MONOMIND_ALLOW_NO_ATTESTATIONS: '1' };
    expect(runMain(fakeRegistry(), env).status).toBe(0);
  });
});

const temps: string[] = [];
afterEach(() => {
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
});

// reason: the fake npm on PATH is a POSIX script
describe.skipIf(process.platform === 'win32')('check-release-attestations.mjs', () => {
  it('retries npm E404 for a version in MONOMIND_JUST_PUBLISHED, then fails it unattested', () => {
    const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
    const dir = mkdtempSync(join(tmpdir(), 'release-attestations-'));
    temps.push(dir);
    // The first lookup of the pin answers E404; every later one serves it without attestations.
    writeFileSync(
      join(dir, 'npm'),
      `#!/usr/bin/env bash
if [ -e "$0.asked" ]; then echo '{}'; else touch "$0.asked"; echo 'npm error code E404' >&2; exit 1; fi
`,
    );
    chmodSync(join(dir, 'npm'), 0o755);
    const res = spawnSync(
      'node',
      [join(root, 'scripts', 'check-release-attestations.mjs'), '--base', 'HEAD'],
      {
        cwd: root,
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${dir}${delimiter}${process.env.PATH}`,
          MONOMIND_ALLOW_NO_ATTESTATIONS: '',
          MONOMIND_JUST_PUBLISHED: CLI_SPEC,
        },
      },
    );
    expect(res.stdout).toContain('waiting up to 26m');
    expect(res.stderr).toContain('without npm provenance');
    expect(res.stderr).toContain(CLI_SPEC);
    expect(res.status).toBe(1);
  });
});

describe('check-versions', () => {
  it('runs the attestation check and treats it as a registry check', () => {
    const c = CHECKS.find((x: { script: string }) => x.script === 'check-release-attestations.mjs');
    expect(c?.registry).toBe(true);
  });
});
