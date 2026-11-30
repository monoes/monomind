/**
 * An older monomind install must not replace the helpers a newer one wrote:
 * not at session start, not by `init upgrade`, `doctor --fix` or `init`.
 */
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkHelpersFresh, fixStaleHelpers } from '../commands/doctor-helpers-checks.js';
import { VERSION } from '../index.js';
import { executeInit } from '../init/executor.js';
import { HELPERS_VERSION_REL, readHelpersVersion } from '../init/helper-version.js';
import { findSourceHelpersDir } from '../init/shared.js';
import { DEFAULT_INIT_OPTIONS } from '../init/types.js';
import { executeUpgrade } from '../init/upgrade.js';

const SOURCE = findSourceHelpersDir() as string;
/** The release the bundle's own package.json names, as the session hook reads it. */
const BUNDLED = JSON.parse(readFileSync(join(SOURCE, '..', '..', 'package.json'), 'utf8')).version;
const NEWER = '999.0.0';
/** A helper as the newer release left it: unknown to this one. */
const FUTURE = '// helper from a newer release\n';
const HELPERS = ['hook-handler.cjs', 'statusline.cjs', 'handlers/pick-core.cjs'];
const { syncHelpers } = createRequire(import.meta.url)(
  join(SOURCE, 'utils', 'helper-ownership.cjs'),
) as {
  syncHelpers(
    project: string,
    bundled: string,
    names: string[],
  ): { written: string[]; kept: string[]; newer?: { project: string; bundled: string } };
};

let dir: string;
const helper = (rel: string) => join(dir, '.claude', 'helpers', rel);
const read = (rel: string) => readFileSync(helper(rel), 'utf8');
const stamp = (version: string) => {
  mkdirSync(join(dir, '.monomind'), { recursive: true });
  writeFileSync(join(dir, HELPERS_VERSION_REL), JSON.stringify({ version }));
};

/** A project whose helpers a newer release wrote and recorded as its own. */
async function newerProject(): Promise<void> {
  await executeInit({
    ...DEFAULT_INIT_OPTIONS,
    targetDir: dir,
    deferDoctor: true,
    initMemory: false,
  });
  const manifestFile = join(dir, '.monomind', 'init-manifest.json');
  const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
  const { createHash } = await import('node:crypto');
  for (const rel of HELPERS) {
    writeFileSync(helper(rel), FUTURE);
    manifest.files[`.claude/helpers/${rel}`] = createHash('sha256').update(FUTURE).digest('hex');
  }
  writeFileSync(manifestFile, JSON.stringify(manifest));
  stamp(NEWER);
}

const expectUntouched = () => {
  for (const rel of HELPERS) expect(read(rel), rel).toBe(FUTURE);
  expect(readHelpersVersion(dir)).toBe(NEWER);
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mm-helper-downgrade-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('the version that wrote the helpers is recorded', () => {
  it('by init and by init upgrade', async () => {
    await executeInit({
      ...DEFAULT_INIT_OPTIONS,
      targetDir: dir,
      deferDoctor: true,
      initMemory: false,
    });
    expect(readHelpersVersion(dir)).toBe(VERSION);
    rmSync(join(dir, HELPERS_VERSION_REL));
    await executeUpgrade(dir);
    expect(readHelpersVersion(dir)).toBe(VERSION);
  });
});

describe('an older install over newer helpers', () => {
  it('session start refreshes nothing and reports both versions', async () => {
    await newerProject();
    const result = syncHelpers(dir, SOURCE, HELPERS);
    expect(result.written).toEqual([]);
    expect(result.newer).toEqual({ project: NEWER, bundled: BUNDLED });
    expectUntouched();
  });

  it('session start still refreshes from an equal or newer bundle, and records it', async () => {
    await newerProject();
    // A bundle laid out as the published package is: <pkg>/.claude/helpers.
    const pkg = join(dir, 'newest');
    cpSync(SOURCE, join(pkg, '.claude', 'helpers'), { recursive: true });
    writeFileSync(join(pkg, 'package.json'), JSON.stringify({ version: '1000.0.0' }));
    const result = syncHelpers(dir, join(pkg, '.claude', 'helpers'), HELPERS);
    expect(result.written.sort()).toEqual([...HELPERS].sort());
    expect(readHelpersVersion(dir)).toBe('1000.0.0');
  });

  it('init upgrade keeps them and says why', async () => {
    await newerProject();
    const result = await executeUpgrade(dir);
    expectUntouched();
    expect(result.warnings?.join('\n')).toMatch(
      new RegExp(`helpers.*${NEWER}.*older.*${VERSION.replaceAll('.', '\\.')}`),
    );
    expect(result.updated.filter((f) => f.startsWith('.claude/helpers/utils'))).toEqual([]);
  });

  it('doctor warns and --fix changes nothing', async () => {
    await newerProject();
    const check = await checkHelpersFresh(dir);
    expect(check.status).toBe('warn');
    expect(check.message).toContain(NEWER);
    expect(await fixStaleHelpers({ cwd: dir })).toBe(false);
    expectUntouched();
  });

  it('a plain init re-run keeps them; init --force replaces them', async () => {
    await newerProject();
    const options = {
      ...DEFAULT_INIT_OPTIONS,
      targetDir: dir,
      deferDoctor: true,
      initMemory: false,
    };
    await executeInit(options);
    expectUntouched();
    await executeInit({ ...options, force: true });
    expect(read('hook-handler.cjs')).not.toBe(FUTURE);
    expect(readHelpersVersion(dir)).toBe(VERSION);
    expect(existsSync(helper('statusline.cjs'))).toBe(true);
  });
});
