import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { initKnowledgeGraph } from '../init/init-post-steps.js';
import type { InitResult } from '../init/types.js';
import { openReadOnlyDb } from '../mcp-tools/query-script-memory-helpers.js';
import {
  loadPatternDbDriver,
  setPatternDbDriverForTests,
} from '../memory/intelligence-pattern-db.js';
import { inspectStore } from '../memory/memory-store-health.js';
import { MeshStore } from '../mesh/store.js';
import {
  diagnoseNativeLoadError,
  planAutoRebuild,
  probeMonographSqliteBinding,
} from '../utils/native-binding.js';
import {
  checkNodeEngineFloor,
  commandRequiresNativeSqlite,
  parseNodeVersion,
} from '../utils/node-version.mjs';
import { mkdtempSync } from './tmp-track.js';

const CLI_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const BIN_CLI = join(CLI_ROOT, 'bin', 'cli.js');
const BIN_MCP = join(CLI_ROOT, 'bin', 'mcp-server.js');

const realNodeVersion = process.version;
const realVersionsNode = process.versions.node;

function stubProcessNodeVersion(ver: string): () => void {
  const bare = ver.replace(/^v/, '');
  const prefixed = `v${bare}`;
  Object.defineProperty(process, 'version', { value: prefixed, configurable: true });
  Object.defineProperty(process.versions, 'node', { value: bare, configurable: true });
  return () => {
    Object.defineProperty(process, 'version', { value: realNodeVersion, configurable: true });
    Object.defineProperty(process.versions, 'node', {
      value: realVersionsNode,
      configurable: true,
    });
  };
}

function writeVersionPreload(dir: string, version: string): string {
  const bare = version.replace(/^v/, '');
  const prefixed = `v${bare}`;
  const shimPath = join(dir, `node-ver-${bare}.mjs`);
  writeFileSync(
    shimPath,
    `Object.defineProperty(process, 'version', { value: ${JSON.stringify(prefixed)}, configurable: true });\n` +
      `Object.defineProperty(process.versions, 'node', { value: ${JSON.stringify(bare)}, configurable: true });\n`,
  );
  return pathToFileURL(shimPath).href;
}

function isolatedEnv(homeDir: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    HOME: homeDir,
    XDG_DATA_HOME: join(homeDir, '.local', 'share'),
    XDG_STATE_HOME: join(homeDir, '.local', 'state'),
    XDG_CONFIG_HOME: join(homeDir, '.config'),
    XDG_CACHE_HOME: join(homeDir, '.cache'),
    XDG_RUNTIME_DIR: join(homeDir, 'runtime'),
    MONOMIND_AUTO_UPDATE: 'false',
    MONOMIND_OFFLINE: '1',
    CI: '1',
  };
}

describe('node-version floor helper (#959)', () => {
  it('accepts exact floor and higher major versions including minor < 22 (24.21.0, 25.9.0)', () => {
    for (const ver of [
      'v22.22.0',
      '22.22.0',
      'v22.24.0',
      'v23.0.0',
      'v24.21.0',
      'v25.9.0',
      'v26.0.0',
    ]) {
      expect(checkNodeEngineFloor(ver, '>=22.22.0').ok, `expected ${ver} to pass`).toBe(true);
    }
  });

  it('rejects Node versions below the engines floor', () => {
    for (const ver of ['v22.21.9', 'v22.12.0', '22.12.0', 'v20.19.0', 'v18.20.0', 'v16.0.0']) {
      const check = checkNodeEngineFloor(ver, '>=22.22.0');
      expect(check.ok, `expected ${ver} to fail`).toBe(false);
      expect(check.required).toBe('22.22.0');
    }
  });

  it('parses prerelease and bare version strings', () => {
    expect(parseNodeVersion('v24.21.0-rc.1')).toEqual({ major: 24, minor: 21, patch: 0 });
    expect(parseNodeVersion('22.12.0')).toEqual({ major: 22, minor: 12, patch: 0 });
  });

  it('only flags CLI commands that unconditionally require native better-sqlite3', () => {
    expect(commandRequiresNativeSqlite([])).toBe(false);
    expect(commandRequiresNativeSqlite(['--version'])).toBe(false);
    expect(commandRequiresNativeSqlite(['-V'])).toBe(false);
    expect(commandRequiresNativeSqlite(['--help'])).toBe(false);
    expect(commandRequiresNativeSqlite(['doctor'])).toBe(false);
    expect(commandRequiresNativeSqlite(['init', '--yes'])).toBe(false);
    expect(commandRequiresNativeSqlite(['config', 'list'])).toBe(false);
    expect(commandRequiresNativeSqlite(['memory', 'list'])).toBe(false);
    expect(commandRequiresNativeSqlite(['monograph'])).toBe(false);
    expect(commandRequiresNativeSqlite(['monograph', '--help'])).toBe(false);
    expect(commandRequiresNativeSqlite(['monograph', 'build', '--help'])).toBe(false);
    expect(commandRequiresNativeSqlite(['mcp', '--help'])).toBe(false);
    expect(commandRequiresNativeSqlite(['mcp', 'status'])).toBe(false);

    expect(commandRequiresNativeSqlite(['monograph', 'build'])).toBe(true);
    expect(commandRequiresNativeSqlite(['monograph', 'search', '-q', 'foo'])).toBe(true);
    expect(commandRequiresNativeSqlite(['kg', 'stats'])).toBe(true);
    expect(commandRequiresNativeSqlite(['--no-color', 'monograph', 'build'])).toBe(true);
  });
});

describe('in-process guards against better-sqlite3 segfault on Node < 22.22.0 (#959)', () => {
  afterEach(() => {
    setPatternDbDriverForTests(undefined);
  });

  it('probeMonographSqliteBinding returns node-version diagnosis and refuses auto-rebuild', () => {
    const diag = probeMonographSqliteBinding({ nodeVersion: 'v22.12.0', runtimeAbi: '127' });
    expect(diag.status).toBe('node-version');
    expect(diag.summary).toContain('22.22.0');
    expect(diag.summary).toContain('v22.12.0');
    expect(diag.fix).toContain('22.22');
    expect(planAutoRebuild(diag, { isWritable: () => true }).attempt).toBe(false);
  });

  it('diagnoseNativeLoadError classifies a segfault on Node < 22.22.0 as node-version', () => {
    const diag = diagnoseNativeLoadError(
      new Error('probe exited with status null (killed by SIGSEGV)'),
      'better-sqlite3',
      { nodeVersion: 'v22.12.0', runtimeAbi: '127' },
    );
    expect(diag.status).toBe('node-version');
    expect(diag.summary).toContain('22.22.0');
    expect(diag.fix).toContain('22.22');
  });

  it('inspectStore degrades to unchecked with a Node version reason below 22.22.0', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mm-959-store-'));
    const dbFile = join(dir, 'memory.db');
    writeFileSync(dbFile, 'not-a-real-db');
    const restore = stubProcessNodeVersion('v22.12.0');
    try {
      const health = inspectStore(dbFile);
      expect(health.state).toBe('unchecked');
      expect(health.reason).toContain('22.22.0');
      expect(health.reason).toContain('v22.12.0');
    } finally {
      restore();
    }
  });

  it('loadPatternDbDriver degrades to null (JSON fallback) below 22.22.0', () => {
    setPatternDbDriverForTests(undefined);
    const restore = stubProcessNodeVersion('v22.12.0');
    try {
      expect(loadPatternDbDriver()).toBeNull();
    } finally {
      restore();
    }
  });

  it('MeshStore.open rejects with a clear Node version error below 22.22.0', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mm-959-mesh-'));
    const restore = stubProcessNodeVersion('v22.12.0');
    try {
      await expect(MeshStore.open(join(dir, 'mesh.db'))).rejects.toThrow(/22\.22\.0/);
    } finally {
      restore();
    }
  });

  it('openReadOnlyDb throws a clear Node version error below 22.22.0', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mm-959-qs-'));
    const restore = stubProcessNodeVersion('v22.12.0');
    try {
      expect(() => openReadOnlyDb(join(dir, 'memory.db'))).toThrow(/22\.22\.0/);
    } finally {
      restore();
    }
  });

  it('initKnowledgeGraph skips spawning a segfaulting child and warns below 22.22.0', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mm-959-init-'));
    const result: InitResult = {
      success: true,
      platform: {
        os: 'darwin',
        arch: 'arm64',
        nodeVersion: 'v22.12.0',
        shell: 'zsh',
        homeDir: dir,
        configDir: dir,
      },
      created: { directories: [], files: [] },
      updated: [],
      skipped: [],
      removed: [],
      errors: [],
      summary: { skillsCount: 0, commandsCount: 0, agentsCount: 0, hooksEnabled: 0 },
    };
    const restore = stubProcessNodeVersion('v22.12.0');
    try {
      await initKnowledgeGraph(dir, result);
      expect(existsSync(join(dir, '.monomind', 'graph', 'build.lock'))).toBe(false);
      expect(result.warnings?.some((w) => w.includes('22.22.0') && w.includes('v22.12.0'))).toBe(
        true,
      );
    } finally {
      restore();
    }
  });
});

describe('CLI bin, MCP server, and doctor entry points under simulated Node versions (#959)', () => {
  it('allows commands that never load better-sqlite3 (--version, --help, monograph --help) on v22.12.0', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mm-959-bin-'));
    const preload = writeVersionPreload(dir, '22.12.0');
    const env = isolatedEnv(dir);

    for (const args of [['--version'], ['--help'], ['monograph', '--help']]) {
      const res = spawnSync(process.execPath, ['--import', preload, BIN_CLI, ...args], {
        cwd: dir,
        env,
        encoding: 'utf8',
      });
      expect(res.status, `args=${args.join(' ')} stderr=${res.stderr}`).toBe(0);
    }
  });

  it('refuses monograph build cleanly on v22.12.0 with required and current Node versions', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mm-959-mono-'));
    const preload = writeVersionPreload(dir, '22.12.0');
    const res = spawnSync(process.execPath, ['--import', preload, BIN_CLI, 'monograph', 'build'], {
      cwd: dir,
      env: isolatedEnv(dir),
      encoding: 'utf8',
    });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('22.22.0');
    expect(res.stderr).toContain('v22.12.0');
  });

  it('refuses MCP server entry points cleanly on v22.12.0 (bin/mcp-server.js and bin/cli.js stdio fast path)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mm-959-mcp-'));
    const preload = writeVersionPreload(dir, '22.12.0');
    const env = isolatedEnv(dir);

    const standalone = spawnSync(process.execPath, ['--import', preload, BIN_MCP], {
      cwd: dir,
      env,
      input: '',
      encoding: 'utf8',
    });
    expect(standalone.status).toBe(1);
    expect(standalone.stderr).toContain('22.22.0');
    expect(standalone.stderr).toContain('v22.12.0');

    const fastPath = spawnSync(process.execPath, ['--import', preload, BIN_CLI, 'mcp', 'start'], {
      cwd: dir,
      env,
      input: '',
      encoding: 'utf8',
    });
    expect(fastPath.status).toBe(1);
    expect(fastPath.stderr).toContain('22.22.0');
    expect(fastPath.stderr).toContain('v22.12.0');

    const httpStart = spawnSync(
      process.execPath,
      ['--import', preload, BIN_CLI, 'mcp', 'start', '-t', 'http'],
      { cwd: dir, env, encoding: 'utf8' },
    );
    expect(httpStart.status).toBe(1);
    expect(`${httpStart.stdout}${httpStart.stderr}`).toContain('22.22.0');
    expect(`${httpStart.stdout}${httpStart.stderr}`).toContain('v22.12.0');
  });

  it('allows Node 24.21.0 and 25.9.0 in MCP server and CLI bin', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mm-959-ok-'));
    const env = isolatedEnv(dir);
    for (const ver of ['24.21.0', '25.9.0']) {
      const preload = writeVersionPreload(dir, ver);
      const initReq = `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })}\n`;
      const res = spawnSync(process.execPath, ['--import', preload, BIN_MCP], {
        cwd: dir,
        env,
        input: initReq,
        encoding: 'utf8',
        timeout: 15_000,
      });
      expect(res.status, `ver=${ver} stderr=${res.stderr}`).toBe(0);
      expect(res.stdout).toContain('"serverInfo"');
    }
  });

  it('runs doctor -c native and -c hook-monograph cleanly on v22.12.0 without crashing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mm-959-doc-'));
    mkdirSync(join(dir, 'src'), { recursive: true });
    const preload = writeVersionPreload(dir, '22.12.0');
    const env = isolatedEnv(dir);

    const nativeRes = spawnSync(
      process.execPath,
      ['--import', preload, BIN_CLI, 'doctor', '-c', 'native', '--offline', '--json'],
      { cwd: dir, env, encoding: 'utf8', timeout: 20_000 },
    );
    expect(nativeRes.signal).toBeNull();
    expect(nativeRes.status).toBe(1);
    const nativePayload = JSON.parse(nativeRes.stdout);
    expect(nativePayload.results[0].status).toBe('fail');
    expect(nativePayload.results[0].message).toContain('22.22.0');
    expect(nativePayload.results[0].message).toContain('v22.12.0');

    const hookRes = spawnSync(
      process.execPath,
      ['--import', preload, BIN_CLI, 'doctor', '-c', 'hook-monograph', '--offline', '--json'],
      { cwd: dir, env, encoding: 'utf8', timeout: 20_000 },
    );
    expect(hookRes.signal).toBeNull();
    expect(hookRes.status).toBe(0);
    const hookPayload = JSON.parse(hookRes.stdout);
    expect(hookPayload.results[0].message).toContain('22.22.0');
    expect(hookPayload.results[0].message).toContain('v22.12.0');
  });

  it('runs init --yes --no-install --skip-claude cleanly on v22.12.0 without crashing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mm-959-init-cli-'));
    mkdirSync(join(dir, 'src'), { recursive: true });
    writeFileSync(join(dir, 'src', 'app.ts'), 'export const x = 1;\n');
    const preload = writeVersionPreload(dir, '22.12.0');
    const res = spawnSync(
      process.execPath,
      ['--import', preload, BIN_CLI, 'init', '--yes', '--no-install', '--skip-claude'],
      { cwd: dir, env: isolatedEnv(dir), encoding: 'utf8', timeout: 30_000 },
    );
    expect(res.signal).toBeNull();
    expect(res.status).toBe(0);
    expect(`${res.stdout}${res.stderr}`).toContain('22.22.0');
  });
});
