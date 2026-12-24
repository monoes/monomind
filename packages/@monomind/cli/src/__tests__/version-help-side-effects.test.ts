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

const netGuardPreload = join(scratch, 'net-guard-preload.mjs');
writeFileSync(
  netGuardPreload,
  [
    "import fs from 'node:fs';",
    "import http from 'node:http';",
    "import https from 'node:https';",
    "import net from 'node:net';",
    "import tls from 'node:tls';",
    'const logFile = process.env.MONOMIND_TEST_NET_LOG;',
    'function block(api, target) {',
    '  if (logFile) fs.appendFileSync(logFile, `${api}:${target}\\n`);',
    '  throw new Error(`Unexpected outbound request during --version/--help: ${api} ${target}`);',
    '}',
    'globalThis.fetch = function(input) {',
    "  const url = typeof input === 'string' ? input : input?.url || String(input);",
    "  block('fetch', url);",
    '};',
    "for (const [name, mod] of [['http', http], ['https', https]]) {",
    "  for (const fn of ['request', 'get']) {",
    '    mod[fn] = function(a) {',
    "      const target = typeof a === 'string' ? a : (a?.href || `${a?.hostname || a?.host || ''}:${a?.port || ''}`);",
    '      block(`${name}.${fn}`, target);',
    '    };',
    '  }',
    '}',
    'net.connect = function(opts) {',
    "  block('net.connect', typeof opts === 'object' ? `${opts?.host || ''}:${opts?.port || ''}` : String(opts));",
    '};',
    'tls.connect = function(opts) {',
    "  block('tls.connect', typeof opts === 'object' ? `${opts?.host || opts?.servername || ''}:${opts?.port || ''}` : String(opts));",
    '};',
  ].join('\n'),
  'utf-8',
);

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
  const netLog = join(base, 'net.log');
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
  env.MONOMIND_TEST_NET_LOG = netLog;

  const stdout = execFileSync(process.execPath, ['--import', netGuardPreload, CLI_BIN, ...args], {
    cwd,
    encoding: 'utf-8',
    env,
  });

  let networkAttempts: string[] = [];
  try {
    networkAttempts = readFileSync(netLog, 'utf-8').trim().split('\n').filter(Boolean);
  } catch {
    // no network log written -> zero attempts
  }

  return {
    stdout,
    homeEntries: listTree(home),
    cwdEntries: listTree(cwd),
    networkAttempts,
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
  ])('monomind %s creates no files in HOME or cwd and makes no outbound requests', (...args) => {
    const { stdout, homeEntries, cwdEntries, networkAttempts } = runIsolated(args);
    expect(stdout.length).toBeGreaterThan(0);
    expect(homeEntries).toEqual([]);
    expect(cwdEntries).toEqual([]);
    expect(networkAttempts).toEqual([]);
  });

  it('the network preload guard fails if a process attempts an outbound request', () => {
    expect(() =>
      execFileSync(
        process.execPath,
        ['--import', netGuardPreload, '-e', "fetch('https://registry.npmjs.org/monomind')"],
        { encoding: 'utf-8', stdio: 'pipe' },
      ),
    ).toThrow(/Unexpected outbound request/);
  });

  it('--version still reads an existing cached update tagline without modifying it', () => {
    const stateContent = JSON.stringify({
      lastCheck: '2020-01-01T00:00:00.000Z',
      checksToday: 0,
      date: '2020-01-01',
      packageVersions: { '@monoes/monomindcli': '99.0.0' },
    });
    let statePath = '';
    const { stdout, homeEntries, networkAttempts } = runIsolated(['--version'], (home) => {
      mkdirSync(join(home, '.monomind'), { recursive: true });
      statePath = join(home, '.monomind', 'update-state.json');
      writeFileSync(statePath, stateContent, 'utf-8');
    });

    expect(stdout).toBe(`monomind v${version}  ↑ v99.0.0 available\n`);
    expect(homeEntries.sort()).toEqual(['.monomind', '.monomind/update-state.json']);
    expect(readFileSync(statePath, 'utf-8')).toBe(stateContent);
    expect(networkAttempts).toEqual([]);
  });
});
