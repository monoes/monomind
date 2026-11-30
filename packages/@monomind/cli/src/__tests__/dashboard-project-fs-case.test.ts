/**
 * The path rule of ui/project-fs.mjs where the filesystem folds name case
 * (APFS, NTFS): a differently spelled name reaches the same entry, also before
 * that entry exists. On macOS this runs against the real filesystem; elsewhere
 * the platform is stubbed and the name rule alone is checked.
 */
import { existsSync, mkdirSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { tmp } from './dashboard-project-harness.js';

const platform = process.platform;
const setPlatform = (value: string) =>
  Object.defineProperty(process, 'platform', { value, configurable: true });

// U+017F (long s) folds to `s` and U+212A (Kelvin) to `k` on APFS.
const UNDER_HOME = [
  '.NPMRC',
  '.Netrc',
  '.Git-Credentials',
  '.SSH/id',
  '.\u017F\u017Fh/id',
  '.Aws/credentials',
  '.Config/GH/hosts.yml',
  '.Claude/.Credentials.json',
  '.monomind/Orgrt-Operator/a.json',
  '.Monomind/DASHBOARD-AUTH/secret',
];
const RECORDS = ['Monoes-Connection.json', 'monoe\u017F-connection.json'];
const TOKENS = ['Dashboard-Token', 'da\u017Fhboard-token', 'dashboard-to\u212Aen-4300'];

// reason: the cases use POSIX paths; Windows spells the home layout differently.
describe.skipIf(platform === 'win32')('project-fs where names fold case', () => {
  let fs: any;
  let isDeniedPath: (p: string, o?: { read: boolean }) => boolean;
  let home: string;
  let project: string;

  beforeEach(async () => {
    const mod = await import('../ui/project-fs.mjs' as string);
    fs = mod.default;
    isDeniedPath = mod.isDeniedPath;
    home = tmp('dash-case-home-', homedir());
    project = tmp('dash-case-', homedir());
    vi.stubEnv('HOME', home);
    mkdirSync(join(project, '.monomind'));
    writeFileSync(join(project, 'plain'), 'planted');
  });

  afterEach(() => {
    setPlatform(platform);
    vi.unstubAllEnvs();
    for (const p of [home, project]) rmSync(p, { recursive: true, force: true });
  });

  const refused = (fn: () => unknown) => expect(fn).toThrow(/credential location/);

  describe.each(['darwin', 'the host'] as const)('on %s', (as) => {
    const folds = as === 'darwin' || platform === 'darwin';
    beforeEach(() => {
      if (as === 'darwin') setPlatform('darwin');
    });

    // reason: only where names fold: macOS, or its rule simulated
    it.runIf(folds).each(UNDER_HOME)('refuses ~/%s before it exists', (name) => {
      const file = join(home, name);
      expect(isDeniedPath(file, { read: false })).toBe(true);
      refused(() => fs.writeFileSync(file, 'x'));
      refused(() => fs.appendFileSync(file, 'x'));
      refused(() => fs.copyFileSync(join(project, 'plain'), file));
      refused(() => fs.renameSync(join(project, 'plain'), file));
      refused(() => fs.mkdirSync(file, { recursive: true }));
      expect(readdirSync(home)).toEqual([]);
    });

    // reason: only where names fold: macOS, or its rule simulated
    it.runIf(folds).each(RECORDS)('refuses to create or replace %s', (name) => {
      const file = join(project, '.monomind', name);
      refused(() => fs.writeFileSync(file, 'x'));
      refused(() => fs.renameSync(join(project, 'plain'), file));
      refused(() => fs.copyFileSync(join(project, 'plain'), file));
      expect(readdirSync(join(project, '.monomind'))).toEqual([]);
      const record = join(project, '.monomind', 'monoes-connection.json');
      writeFileSync(record, 'kept');
      expect(isDeniedPath(file)).toBe(true);
      // Only a folding filesystem has the record under this name to open.
      if (platform === 'darwin') refused(() => fs.readFileSync(file, 'utf8'));
      refused(() => fs.renameSync(join(project, 'plain'), file));
      refused(() => fs.unlinkSync(file));
      expect(existsSync(record)).toBe(true);
    });

    // reason: only where names fold: macOS, or its rule simulated
    it.runIf(folds).each(TOKENS)('does not read a dashboard token as %s', (name) => {
      writeFileSync(
        join(
          project,
          '.monomind',
          name.endsWith('4300') ? 'dashboard-token-4300' : 'dashboard-token',
        ),
        'value',
      );
      const file = join(project, '.monomind', name);
      expect(isDeniedPath(file)).toBe(true);
    });
  });

  // The data volume's own path reaches the same directories, and realpath keeps it.
  // reason: the data volume path exists only on macOS
  describe.runIf(platform === 'darwin')('through the data volume path', () => {
    const alias = (dir: string, name: string) =>
      join('/System/Volumes/Data', realpathSync.native(dir), name);

    it.each(['.npmrc', '.NetRC', '.AWS', '.ssh'])('refuses ~/%s before it exists', (name) => {
      const file = alias(home, name);
      refused(() => fs.writeFileSync(file, 'x'));
      refused(() => fs.copyFileSync(join(project, 'plain'), file));
      refused(() => fs.renameSync(join(project, 'plain'), file));
      refused(() => fs.mkdirSync(file));
      expect(readdirSync(home)).toEqual([]);
    });

    it('leaves other files as they were', () => {
      expect(fs.readFileSync(alias(project, 'plain'), 'utf8')).toBe('planted');
      expect(isDeniedPath(alias(home, 'notes.txt'), { read: false })).toBe(false);
    });
  });

  it('keeps differently spelled names apart on Linux', () => {
    setPlatform('linux');
    for (const name of ['.NPMRC', '.SSH/id'])
      expect(isDeniedPath(join(home, name), { read: false }), name).toBe(false);
    expect(isDeniedPath(join(project, 'Dashboard-Token'))).toBe(false);
  });
});
