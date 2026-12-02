/**
 * The CLI pins the tarball integrity of monofence-ai, a workspace package it also installs on first
 * use. No test or release check compared it with a tarball: a wrong value passed everything and
 * shipped a CLI whose first-use install fails. The registry and `pnpm pack` are injected, so this
 * runs offline.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { OPTIONAL_DEPENDENCY_LOCKS } from '../../packages/@monomind/cli/src/utils/optional-deps-locks.js';
import {
  checkFirstUsePins,
  packIntegrity,
  workspaceTarballPins,
  // @ts-expect-error plain .mjs script without types
} from '../../scripts/check-first-use-pins.mjs';
// @ts-expect-error plain .mjs script without types
import { loadWorkspace } from '../../scripts/check-release-deps.mjs';

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));

describe('the first-use pins of the real workspace', () => {
  const workspace = loadWorkspace();
  const pins = workspaceTarballPins(OPTIONAL_DEPENDENCY_LOCKS, workspace);

  it('covers monofence-ai, and only packages published from this repository', () => {
    expect(pins).toEqual([
      {
        name: 'monofence-ai',
        version: workspace.get('monofence-ai').version,
        integrity: expect.stringMatching(/^sha512-[A-Za-z0-9+/]{86}==$/),
      },
    ]);
  });

  it('only pins packages the CLI depends on, so each is published before it', () => {
    const cli = workspace.get('@monoes/monomindcli');
    for (const { name } of pins) expect(cli.deps).toContain(name);
  });

  it('is checked before anything is published, and again before the CLI is', () => {
    const workflow = readFileSync(join(REPO_ROOT, '.github/workflows/release.yml'), 'utf8');
    const at = (text: string) => workflow.indexOf(text);
    expect(at('node scripts/check-first-use-pins.mjs')).toBeGreaterThan(at('pnpm run build'));
    expect(at('node scripts/check-first-use-pins.mjs')).toBeLessThan(at('pnpm publish $flags'));
    const cli = JSON.parse(
      readFileSync(join(REPO_ROOT, 'packages/@monomind/cli/package.json'), 'utf8'),
    );
    const steps: string[] = cli.scripts.prepublishOnly.split('&&').map((s: string) => s.trim());
    const check = steps.indexOf('node ../../../scripts/check-first-use-pins.mjs');
    expect(check).toBeGreaterThan(steps.indexOf('npm run build'));
  });
});

describe('checkFirstUsePins', () => {
  const pins = [{ name: 'fence', version: '2.0.0', integrity: 'sha512-pinned' }];
  const workspace = new Map([['fence', { name: 'fence', version: '2.0.0', dir: '/fence' }]]);
  const never = () => {
    throw new Error('should not be called');
  };
  const run = (over: Record<string, unknown> = {}) =>
    checkFirstUsePins({
      pins,
      workspace,
      justPublished: new Set(),
      fetchIntegrity: () => null,
      packIntegrity: () => 'sha512-pinned',
      sleep: never,
      log: () => {},
      ...over,
    });

  it('accepts a version not on npm yet whose pack matches the pin', () => {
    const packed: string[] = [];
    const pack = (dir: string) => {
      packed.push(dir);
      return 'sha512-pinned';
    };
    expect(run({ packIntegrity: pack })).toEqual([]);
    expect(packed).toEqual(['/fence']);
  });

  it('rejects one whose pack differs, naming both values', () => {
    const [problem] = run({ packIntegrity: () => 'sha512-built' });
    expect(problem).toContain('fence@2.0.0');
    expect(problem).toContain('pinned sha512-pinned');
    expect(problem).toContain('pnpm pack sha512-built');
  });

  it('holds a published version to what npm serves, without packing', () => {
    expect(run({ fetchIntegrity: () => 'sha512-pinned', packIntegrity: never })).toEqual([]);
    const [problem] = run({ fetchIntegrity: () => 'sha512-served', packIntegrity: never });
    expect(problem).toContain('npm serves sha512-served');
  });

  it('rejects a pin at another version than the workspace declares', () => {
    const old = new Map([['fence', { name: 'fence', version: '2.1.0', dir: '/fence' }]]);
    const [problem] = run({ workspace: old, fetchIntegrity: never, packIntegrity: never });
    expect(problem).toContain('pins fence@2.0.0, the workspace declares 2.1.0');
  });

  it('fails rather than fall back to a pack when the registry cannot be read', () => {
    const fetchIntegrity = () => {
      throw new Error('registry down');
    };
    expect(() => run({ fetchIntegrity, packIntegrity: never })).toThrow('registry down');
  });

  describe('a version this run published', () => {
    const justPublished = new Set(['fence@2.0.0']);

    it('is waited for and compared with what npm serves', () => {
      let lookups = 0;
      const slept: number[] = [];
      const problems = run({
        justPublished,
        fetchIntegrity: () => (++lookups < 3 ? null : 'sha512-served'),
        packIntegrity: never,
        sleep: (s: number) => slept.push(s),
      });
      expect(slept).toHaveLength(2);
      expect(problems[0]).toContain('npm serves sha512-served');
    });

    it.each([
      ['npm never serves it', () => null, 'not served by npm'],
      [
        'the registry stays unreachable',
        () => {
          throw new Error('down');
        },
        'could not reach the npm registry',
      ],
    ])('fails when %s, even though a pack would match', (_why, fetchIntegrity, reason) => {
      const problems = run({ justPublished, fetchIntegrity, sleep: () => {} });
      expect(problems).toHaveLength(1);
      expect(problems[0]).toContain(reason);
    });
  });
});

describe('check-first-use-pins.mjs run as a script', () => {
  it('runs through a symlinked path with a space, and fails without a build', () => {
    const root = mkdtempSync(join(tmpdir(), 'first use '));
    const scripts = join(root, 'real', 'scripts');
    mkdirSync(scripts, { recursive: true });
    for (const name of [
      'check-first-use-pins.mjs',
      'check-release-deps.mjs',
      'release-packages.mjs',
      'npm-propagation.mjs',
    ])
      copyFileSync(join(REPO_ROOT, 'scripts', name), join(scripts, name));
    symlinkSync(join(root, 'real'), join(root, 'link'), 'junction');
    const res = spawnSync(
      process.execPath,
      [join(root, 'link', 'scripts', 'check-first-use-pins.mjs')],
      { encoding: 'utf8' },
    );
    // A check that silently does nothing exits 0 and lets the publish through.
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('run `pnpm run build` first');
  });
});

describe('packIntegrity', () => {
  // The packer is injected: the test environment drops PATH entries under the
  // real home, where pnpm lives on developer machines and on CI runners.
  it('is the sha512 of the packed tarball and leaves nothing behind', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pack-integrity-'));
    writeFileSync(join(dir, 'index.js'), 'export const a = 1;\n');
    const outputs: string[] = [];
    const pack = (from: string, out: string) => {
      outputs.push(out);
      copyFileSync(join(from, 'index.js'), join(out, 'scratch-pkg-1.0.0.tgz'));
    };
    const expected = createHash('sha512')
      .update(readFileSync(join(dir, 'index.js')))
      .digest('base64');
    expect(packIntegrity(dir, pack)).toBe(`sha512-${expected}`);
    writeFileSync(join(dir, 'index.js'), 'export const a = 2;\n');
    expect(packIntegrity(dir, pack)).not.toBe(`sha512-${expected}`);
    expect(outputs.filter((out) => existsSync(out))).toEqual([]);
  });
});
