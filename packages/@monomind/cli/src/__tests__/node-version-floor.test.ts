import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { generateHookHandler } from '../init/helpers-hook-handler.js';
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
const realVersionsNapi = process.versions.napi;

function stubProcessNode(ver: string, napi: string): () => void {
  const bare = ver.replace(/^v/, '');
  const prefixed = `v${bare}`;
  Object.defineProperty(process, 'version', { value: prefixed, configurable: true });
  Object.defineProperty(process.versions, 'node', { value: bare, configurable: true });
  Object.defineProperty(process.versions, 'napi', { value: napi, configurable: true });
  return () => {
    Object.defineProperty(process, 'version', { value: realNodeVersion, configurable: true });
    Object.defineProperty(process.versions, 'node', {
      value: realVersionsNode,
      configurable: true,
    });
    Object.defineProperty(process.versions, 'napi', {
      value: realVersionsNapi,
      configurable: true,
    });
  };
}

function writeVersionPreload(dir: string, version: string, napi: string): string {
  const bare = version.replace(/^v/, '');
  const prefixed = `v${bare}`;
  const shimPath = join(dir, `node-ver-${bare}-napi${napi}.mjs`);
  writeFileSync(
    shimPath,
    `Object.defineProperty(process, 'version', { value: ${JSON.stringify(prefixed)}, configurable: true });\n` +
      `Object.defineProperty(process.versions, 'node', { value: ${JSON.stringify(bare)}, configurable: true });\n` +
      `Object.defineProperty(process.versions, 'napi', { value: ${JSON.stringify(napi)}, configurable: true });\n`,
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

describe('node-version N-API >= 10 helper (#959)', () => {
  it('accepts N-API 10 Node versions (22.14+, 22.20.0, 22.22.0, 23.6+, 24+, 25+)', () => {
    for (const ver of [
      'v22.14.0',
      'v22.20.0',
      'v22.21.9',
      'v22.22.0',
      '22.22.0',
      'v22.24.0',
      'v23.6.0',
      'v24.21.0',
      'v25.9.0',
      'v26.0.0',
    ]) {
      expect(checkNodeEngineFloor(ver, '>=22.22.0').ok, `expected ${ver} to pass`).toBe(true);
    }
  });

  it('rejects Node versions with N-API < 10 (20.19.0, 22.12.0, 22.13.1, 23.0.0, 23.5.0)', () => {
    for (const ver of [
      'v23.5.0',
      'v23.0.0',
      'v22.13.1',
      'v22.12.0',
      '22.12.0',
      'v20.19.0',
      'v18.20.0',
      'v16.0.0',
    ]) {
      const check = checkNodeEngineFloor(ver, '>=22.22.0');
      expect(check.ok, `expected ${ver} to fail`).toBe(false);
      expect(check.required).toBe('22.22.0');
    }
  });

  it('gates on runtime Number(process.versions.napi) >= 10 when called with no args', () => {
    const restore2220 = stubProcessNode('v22.20.0', '10');
    try {
      expect(checkNodeEngineFloor().ok).toBe(true);
    } finally {
      restore2220();
    }

    const restore235 = stubProcessNode('v23.5.0', '9');
    try {
      const check = checkNodeEngineFloor();
      expect(check.ok).toBe(false);
      expect(check.current).toBe('v23.5.0');
      expect(check.napi).toBe(9);
    } finally {
      restore235();
    }
  });

  it('inline fallback hook-handler meetsNodeFloor gates on Number(process.versions.napi) >= 10', () => {
    const src = generateHookHandler();
    const match = src.match(/function meetsNodeFloor\(\)\s*\{[\s\S]*?\n\}/);
    expect(match).not.toBeNull();
    const fn = new Function(`${match![0]}; return meetsNodeFloor();`) as () => boolean;

    const r1 = stubProcessNode('v22.20.0', '10');
    try {
      expect(fn()).toBe(true);
    } finally {
      r1();
    }

    const r2 = stubProcessNode('v23.5.0', '9');
    try {
      expect(fn()).toBe(false);
    } finally {
      r2();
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

describe('in-process guards against better-sqlite3 segfault when N-API < 10 (#959)', () => {
  afterEach(() => {
    setPatternDbDriverForTests(undefined);
  });

  it('probeMonographSqliteBinding refuses N-API < 10 (v22.12.0, v23.5.0) and allows v22.20.0 (N-API 10)', () => {
    for (const [nodeVersion, runtimeAbi] of [
      ['v22.12.0', '127'],
      ['v23.5.0', '131'],
    ] as const) {
      const diag = probeMonographSqliteBinding({ nodeVersion, runtimeAbi, napiVersion: '9' });
      expect(diag.status).toBe('node-version');
      expect(diag.summary).toContain('22.22.0');
      expect(diag.summary).toContain(nodeVersion);
      expect(diag.fix).toContain('22.22');
      expect(planAutoRebuild(diag, { isWritable: () => true }).attempt).toBe(false);
    }

    const okDiag = probeMonographSqliteBinding({
      nodeVersion: 'v22.20.0',
      runtimeAbi: '127',
      napiVersion: '10',
    });
    expect(okDiag.status).toBe('ok');
  });

  it('diagnoseNativeLoadError classifies a segfault on N-API < 10 (v22.12.0, v23.5.0) as node-version', () => {
    for (const nodeVersion of ['v22.12.0', 'v23.5.0']) {
      const diag = diagnoseNativeLoadError(
        new Error('probe exited with status null (killed by SIGSEGV)'),
        'better-sqlite3',
        { nodeVersion, runtimeAbi: '127', napiVersion: '9' },
      );
      expect(diag.status).toBe('node-version');
      expect(diag.summary).toContain('22.22.0');
      expect(diag.fix).toContain('22.22');
    }
  });

  it('inspectStore degrades to unchecked with a Node reason on N-API < 10', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mm-959-store-'));
    const dbFile = join(dir, 'memory.db');
    writeFileSync(dbFile, 'not-a-real-db');
    for (const ver of ['v22.12.0', 'v23.5.0']) {
      const restore = stubProcessNode(ver, '9');
      try {
        const health = inspectStore(dbFile);
        expect(health.state).toBe('unchecked');
        expect(health.reason).toContain('22.22.0');
        expect(health.reason).toContain(ver);
      } finally {
        restore();
      }
    }
  });

  it('loadPatternDbDriver degrades to null on N-API < 10 and loads on v22.20.0 (N-API 10)', () => {
    for (const ver of ['v22.12.0', 'v23.5.0']) {
      setPatternDbDriverForTests(undefined);
      const restore = stubProcessNode(ver, '9');
      try {
        expect(loadPatternDbDriver()).toBeNull();
      } finally {
        restore();
      }
    }
    setPatternDbDriverForTests(undefined);
    const restoreOk = stubProcessNode('v22.20.0', '10');
    try {
      expect(loadPatternDbDriver()).not.toBeNull();
    } finally {
      restoreOk();
    }
  });

  it('MeshStore.open and openReadOnlyDb reject on N-API < 10 (v22.12.0, v23.5.0)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mm-959-mesh-'));
    for (const ver of ['v22.12.0', 'v23.5.0']) {
      const restore = stubProcessNode(ver, '9');
      try {
        await expect(MeshStore.open(join(dir, 'mesh.db'))).rejects.toThrow(/22\.22\.0/);
        expect(() => openReadOnlyDb(join(dir, 'memory.db'))).toThrow(/22\.22\.0/);
      } finally {
        restore();
      }
    }
  });

  it('initKnowledgeGraph skips spawning a segfaulting child and warns on N-API < 10 (v22.12.0, v23.5.0)', async () => {
    for (const ver of ['v22.12.0', 'v23.5.0']) {
      const dir = mkdtempSync(join(tmpdir(), 'mm-959-init-'));
      const result: InitResult = {
        success: true,
        platform: {
          os: 'darwin',
          arch: 'arm64',
          nodeVersion: ver,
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
      const restore = stubProcessNode(ver, '9');
      try {
        await initKnowledgeGraph(dir, result);
        expect(existsSync(join(dir, '.monomind', 'graph', 'build.lock'))).toBe(false);
        expect(result.warnings?.some((w) => w.includes('22.22.0') && w.includes(ver))).toBe(true);
      } finally {
        restore();
      }
    }
  });
});

describe('CLI bin, MCP server, memory, and doctor under simulated Node versions (#959)', () => {
  it('allows commands that never load better-sqlite3 (--version, --help, monograph --help) on v22.12.0', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mm-959-bin-'));
    const preload = writeVersionPreload(dir, '22.12.0', '9');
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

  it('refuses monograph build cleanly on N-API < 10 (v22.12.0, v23.5.0) and allows v22.20.0 (N-API 10)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mm-959-mono-'));
    const env = isolatedEnv(dir);

    for (const ver of ['22.12.0', '23.5.0']) {
      const preload = writeVersionPreload(dir, ver, '9');
      const res = spawnSync(
        process.execPath,
        ['--import', preload, BIN_CLI, 'monograph', 'build'],
        {
          cwd: dir,
          env,
          encoding: 'utf8',
        },
      );
      expect(res.status).toBe(1);
      expect(res.stderr).toContain('22.22.0');
      expect(res.stderr).toContain(`v${ver}`);
    }

    const okPreload = writeVersionPreload(dir, '22.20.0', '10');
    const okRes = spawnSync(
      process.execPath,
      ['--import', okPreload, BIN_CLI, 'monograph', 'stats'],
      { cwd: dir, env, encoding: 'utf8', timeout: 15_000 },
    );
    expect(okRes.stderr).not.toContain('Node.js >=');
    expect(okRes.stderr).not.toContain('Node-API >=');
  });

  it('does not refuse MCP server startup on N-API < 10 (v22.12.0, v23.5.0) or N-API 10 (v22.20.0, v24.21.0)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mm-959-mcp-'));
    const env = isolatedEnv(dir);
    const reqs =
      `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })}\n` +
      `${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })}\n`;

    for (const [ver, napi] of [
      ['22.12.0', '9'],
      ['23.5.0', '9'],
      ['22.20.0', '10'],
      ['24.21.0', '10'],
    ] as const) {
      const preload = writeVersionPreload(dir, ver, napi);
      for (const args of [[BIN_MCP], [BIN_CLI, 'mcp', 'start']]) {
        const res = spawnSync(process.execPath, ['--import', preload, ...args], {
          cwd: dir,
          env,
          input: reqs,
          encoding: 'utf8',
          timeout: 15_000,
        });
        expect(res.status, `ver=${ver} args=${args.join(' ')} stderr=${res.stderr}`).toBe(0);
        expect(res.stdout).toContain('"serverInfo"');
        expect(res.stdout).toContain('"tools"');
      }
    }
  });

  it('existing WAL memory store works on v22.20.0 (N-API 10) and names Node on v22.12.0 / v23.5.0 (N-API 9)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mm-959-mem-'));
    const env = isolatedEnv(dir);

    const storeRes = spawnSync(
      process.execPath,
      [BIN_CLI, 'memory', 'store', '-k', 'k1', '-v', 'hello-959'],
      { cwd: dir, env, encoding: 'utf8', timeout: 20_000 },
    );
    expect(storeRes.status, `store stderr=${storeRes.stderr}`).toBe(0);

    const preload2220 = writeVersionPreload(dir, '22.20.0', '10');
    const store2220 = spawnSync(
      process.execPath,
      ['--import', preload2220, BIN_CLI, 'memory', 'store', '-k', 'k2', '-v', 'hello-2220'],
      { cwd: dir, env, encoding: 'utf8', timeout: 20_000 },
    );
    expect(store2220.status, `22.20 store stderr=${store2220.stderr}`).toBe(0);

    const list2220 = spawnSync(
      process.execPath,
      ['--import', preload2220, BIN_CLI, 'memory', 'list'],
      { cwd: dir, env, encoding: 'utf8', timeout: 20_000 },
    );
    expect(list2220.status, `22.20 list stderr=${list2220.stderr}`).toBe(0);
    expect(list2220.stdout).toContain('k1');
    expect(list2220.stdout).toContain('k2');

    for (const ver of ['22.12.0', '23.5.0']) {
      const preload = writeVersionPreload(dir, ver, '9');
      for (const args of [
        ['memory', 'list'],
        ['memory', 'store', '-k', 'k3', '-v', 'fail'],
      ]) {
        const res = spawnSync(process.execPath, ['--import', preload, BIN_CLI, ...args], {
          cwd: dir,
          env,
          encoding: 'utf8',
          timeout: 20_000,
        });
        const out = `${res.stdout}\n${res.stderr}`;
        expect(res.signal).toBeNull();
        expect(out).toContain('Node.js');
        expect(out).toContain('22.22.0');
        expect(out).toContain(`v${ver}`);
        expect(out).not.toMatch(/install better-sqlite3 \(or rebuild it\)/i);
      }
    }
  });

  it('runs doctor -c native and -c hook-monograph cleanly on v22.12.0 and v23.5.0 without crashing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mm-959-doc-'));
    mkdirSync(join(dir, 'src'), { recursive: true });
    const env = isolatedEnv(dir);

    for (const ver of ['22.12.0', '23.5.0']) {
      const preload = writeVersionPreload(dir, ver, '9');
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
      expect(nativePayload.results[0].message).toContain(`v${ver}`);

      const hookRes = spawnSync(
        process.execPath,
        ['--import', preload, BIN_CLI, 'doctor', '-c', 'hook-monograph', '--offline', '--json'],
        { cwd: dir, env, encoding: 'utf8', timeout: 20_000 },
      );
      expect(hookRes.signal).toBeNull();
      expect(hookRes.status).toBe(0);
      const hookPayload = JSON.parse(hookRes.stdout);
      expect(hookPayload.results[0].message).toContain('22.22.0');
      expect(hookPayload.results[0].message).toContain(`v${ver}`);
    }
  });

  it('runs init --yes --no-install --skip-claude cleanly on v23.5.0 without crashing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mm-959-init-cli-'));
    mkdirSync(join(dir, 'src'), { recursive: true });
    writeFileSync(join(dir, 'src', 'app.ts'), 'export const x = 1;\n');
    const preload = writeVersionPreload(dir, '23.5.0', '9');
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
