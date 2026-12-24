/**
 * `monomind --version`, `-V`, `--help`, `-h`, and `<command> --help` must
 * write no file anywhere under HOME (or cwd) and make no network request.
 * Reading an existing cached update-state.json for the --version tagline is
 * allowed and stays read-only.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI_ROOT = join(__dirname, '..', '..');
const CLI_BIN = join(CLI_ROOT, 'bin', 'cli.js');
const { version } = JSON.parse(readFileSync(join(CLI_ROOT, 'package.json'), 'utf-8'));

const scratch = mkdtempSync(join(tmpdir(), 'monomind-side-effects-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function listTree(dir: string, prefix = ''): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    out.push(rel);
    if (entry.isDirectory()) out.push(...listTree(join(dir, entry.name), rel));
  }
  return out;
}

function runIsolated(args: string[], setupHome?: (home: string) => void) {
  const base = mkdtempSync(join(scratch, 'case-'));
  const home = join(base, 'home');
  const cwd = join(base, 'cwd');
  mkdirSync(home, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  if (setupHome) setupHome(home);

  // Deliberately do NOT set CI=1, MONOMIND_AUTO_UPDATE=false, or MONOMIND_OFFLINE=1:
  // --version and --help must be side-effect-free on their own.
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.CI;
  delete env.CONTINUOUS_INTEGRATION;
  delete env.MONOMIND_AUTO_UPDATE;
  delete env.MONOMIND_FORCE_UPDATE;
  delete env.MONOMIND_OFFLINE;
  delete env.MONOMIND_HOME;
  delete env.MONOMIND_CONFIG;
  delete env.MONOMIND_DATA_DIR;
  delete env.MONOMIND_CWD;
  env.HOME = home;
  env.XDG_CONFIG_HOME = join(home, '.config');
  env.XDG_DATA_HOME = join(home, '.local', 'share');
  env.XDG_STATE_HOME = join(home, '.local', 'state');
  env.XDG_CACHE_HOME = join(home, '.cache');

  const stdout = execFileSync(process.execPath, [CLI_BIN, ...args], {
    cwd,
    encoding: 'utf-8',
    env,
  });

  return {
    stdout,
    homeEntries: listTree(home),
    cwdEntries: listTree(cwd),
  };
}

describe('--version and --help are free of file and network side effects', () => {
  it.each([
    ['--version'],
    ['-V'],
    ['--version', '--json'],
    ['--help'],
    ['-h'],
    ['doctor', '--help'],
    ['memory', '--help'],
  ])('monomind %s creates no files in HOME or cwd', (...args) => {
    const { stdout, homeEntries, cwdEntries } = runIsolated(args);
    expect(stdout.length).toBeGreaterThan(0);
    expect(homeEntries).toEqual([]);
    expect(cwdEntries).toEqual([]);
  });

  it('--version still reads an existing cached update tagline without modifying it', () => {
    const stateContent = JSON.stringify({
      lastCheck: '2020-01-01T00:00:00.000Z',
      checksToday: 0,
      date: '2020-01-01',
      packageVersions: { '@monoes/monomindcli': '99.0.0' },
    });
    let statePath = '';
    const { stdout, homeEntries } = runIsolated(['--version'], (home) => {
      mkdirSync(join(home, '.monomind'), { recursive: true });
      statePath = join(home, '.monomind', 'update-state.json');
      writeFileSync(statePath, stateContent, 'utf-8');
    });

    expect(stdout).toBe(`monomind v${version}  ↑ v99.0.0 available\n`);
    expect(homeEntries.sort()).toEqual(['.monomind', '.monomind/update-state.json']);
    expect(readFileSync(statePath, 'utf-8')).toBe(stateContent);
  });
});
