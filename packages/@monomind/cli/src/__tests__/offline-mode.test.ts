/**
 * Verifies the offline switch (`MONOMIND_OFFLINE=1` / `"true"` and `"offline": true`
 * in config) across every covered outbound request path using the real network guard
 * and stubbed fetch/spawn, plus the CLI startup stderr notice.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ensureManagedChrome } from '../browser/managed-chrome.js';
import { CLI } from '../cli-app.js';
import { depsCommand } from '../commands/deps.js';
import { checkVersionFreshness } from '../commands/doctor-env-checks.js';
import { resolveDoctorMode } from '../commands/doctor-mode.js';
import { wikiCommand } from '../commands/monograph-wiki.js';
import { cveCommand } from '../commands/security-cve.js';
import updateCommand from '../commands/update.js';
import { runEmbeddingsStep } from '../init/embeddings-step.js';
import { provisionModel, provisionRerankerHead } from '../knowledge/eval/model-presence.js';
import { installNetworkGuard, type NetworkGuard } from '../knowledge/eval/network-guard.js';
import { runMonoesProxy } from '../mcp/monoes-proxy.js';
import { downloadReranker } from '../routing/reranker-download.js';
import { reportCrash, setEnabled } from '../services/crash-reporter.js';
import { handleMonoesRoutes } from '../ui/routes-monoes.mjs';
import { checkForUpdates, checkSinglePackage } from '../update/checker.js';
import { executeUpdate, rollbackUpdate } from '../update/executor.js';
import { reserveCheck, shouldCheckForUpdates } from '../update/rate-limiter.js';
import { isLocalhostUrl, isOffline } from '../utils/offline.mjs';
import { autoInstallDisabled, ensureOptionalDependency } from '../utils/optional-deps.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI_ROOT = join(__dirname, '..', '..');
const REPO_ROOT = join(CLI_ROOT, '..', '..', '..');
const req = createRequire(import.meta.url);

const scratch = mkdtempSync(join(tmpdir(), 'monomind-offline-test-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function makeTempDir(label: string): string {
  const dir = mkdtempSync(join(scratch, `${label}-`));
  return dir;
}

describe('isOffline() helper and localhost allowlist', () => {
  it('recognises MONOMIND_OFFLINE=1 and true (case-insensitive) and rejects 0/false/unset', () => {
    const empty = makeTempDir('env-only');
    expect(isOffline({ env: {}, cwd: empty, home: empty })).toBe(false);
    expect(isOffline({ env: { MONOMIND_OFFLINE: '1' }, cwd: empty, home: empty })).toBe(true);
    expect(isOffline({ env: { MONOMIND_OFFLINE: 'true' }, cwd: empty, home: empty })).toBe(true);
    expect(isOffline({ env: { MONOMIND_OFFLINE: 'TRUE' }, cwd: empty, home: empty })).toBe(true);
    expect(isOffline({ env: { MONOMIND_OFFLINE: '0' }, cwd: empty, home: empty })).toBe(false);
    expect(isOffline({ env: { MONOMIND_OFFLINE: 'false' }, cwd: empty, home: empty })).toBe(false);
  });

  it('reads "offline": true from project config (monomind.config.json, .monomind/config.json) and user ~/.monomind/config.json', () => {
    const proj1 = makeTempDir('proj1');
    const home1 = makeTempDir('home1');
    writeFileSync(join(proj1, 'monomind.config.json'), JSON.stringify({ offline: true }));
    expect(isOffline({ env: {}, cwd: proj1, home: home1 })).toBe(true);
    // Explicit MONOMIND_OFFLINE=0 overrides config file
    expect(isOffline({ env: { MONOMIND_OFFLINE: '0' }, cwd: proj1, home: home1 })).toBe(false);

    const proj2 = makeTempDir('proj2');
    mkdirSync(join(proj2, '.monomind'), { recursive: true });
    writeFileSync(join(proj2, '.monomind', 'config.json'), JSON.stringify({ offline: true }));
    expect(isOffline({ env: {}, cwd: proj2, home: home1 })).toBe(true);

    const proj3 = makeTempDir('proj3');
    const home2 = makeTempDir('home2');
    mkdirSync(join(home2, '.monomind'), { recursive: true });
    writeFileSync(join(home2, '.monomind', 'config.json'), JSON.stringify({ offline: true }));
    expect(isOffline({ env: {}, cwd: proj3, home: home2 })).toBe(true);
  });

  it('allows localhost / loopback URLs and rejects external hosts', () => {
    expect(isLocalhostUrl('http://localhost:3000/v1/systemone')).toBe(true);
    expect(isLocalhostUrl('http://127.0.0.1:11434/api/generate')).toBe(true);
    expect(isLocalhostUrl('http://[::1]:8080')).toBe(true);
    expect(isLocalhostUrl('http://app.localhost:4242')).toBe(true);
    expect(isLocalhostUrl('https://api.typesafe.ai')).toBe(false);
    expect(isLocalhostUrl('https://monoes.me/api/mcp')).toBe(false);
    expect(isLocalhostUrl('https://registry.npmjs.org')).toBe(false);
  });
});

describe('offline mode guarantees (with network guard)', () => {
  let guard: NetworkGuard;
  const savedOffline = process.env.MONOMIND_OFFLINE;

  beforeEach(() => {
    process.env.MONOMIND_OFFLINE = '1';
    guard = installNetworkGuard();
  });

  afterEach(() => {
    guard.release();
    if (savedOffline === undefined) delete process.env.MONOMIND_OFFLINE;
    else process.env.MONOMIND_OFFLINE = savedOffline;
    vi.restoreAllMocks();
  });

  it('blocks startup update checks, single-package checks, auto-updates and rollbacks', async () => {
    expect(shouldCheckForUpdates().allowed).toBe(false);
    expect(reserveCheck().allowed).toBe(false);
    const check = await checkForUpdates(undefined, { slotReserved: true });
    expect(check.skipped).toBe(true);
    expect(check.reason).toMatch(/MONOMIND_OFFLINE|offline/i);
    expect(await checkSinglePackage('monomind')).toBeNull();

    const execRes = await executeUpdate(
      {
        package: 'monomind',
        currentVersion: '2.34.0',
        latestVersion: '2.34.1',
        updateType: 'patch',
        shouldAutoUpdate: true,
        priority: 'high',
      },
      { monomind: '2.34.0' },
      false,
    );
    expect(execRes.success).toBe(false);
    expect(execRes.error).toMatch(/MONOMIND_OFFLINE/);

    const rb = await rollbackUpdate('monomind');
    expect(rb.success).toBe(false);
    expect(rb.message).toMatch(/MONOMIND_OFFLINE/);

    const checkCmd = updateCommand.subcommands?.find((c) => c.name === 'check');
    const cmdRes = await checkCmd!.action!({
      args: [],
      flags: { _: [], force: true },
      cwd: scratch,
      interactive: false,
    });
    expect(cmdRes?.success).toBe(false);
    expect(guard.attempts).toEqual([]);
  });

  it('enables doctor offline mode and skips registry/GitHub freshness checks', async () => {
    const mode = resolveDoctorMode({});
    expect(mode.offline).toBe(true);
    const installMode = resolveDoctorMode({ install: true });
    expect(installMode.error).toMatch(/MONOMIND_OFFLINE|offline/i);

    const freshness = await checkVersionFreshness();
    expect(freshness.status).toBe('skipped');
    expect(guard.attempts).toEqual([]);
  });

  it('refuses security cve --check (uncached) and --list with MONOMIND_OFFLINE message', async () => {
    const cwd = makeTempDir('cve');
    const r1 = await cveCommand.action!({
      args: [],
      flags: { _: [], check: 'CVE-2024-12345' },
      cwd,
      interactive: false,
    });
    expect(r1?.success).toBe(false);
    expect(r1?.message ?? '').toMatch(/MONOMIND_OFFLINE/);

    const r2 = await cveCommand.action!({
      args: [],
      flags: { _: [], list: true },
      cwd,
      interactive: false,
    });
    expect(r2?.success).toBe(false);
    expect(r2?.message ?? '').toMatch(/MONOMIND_OFFLINE/);
    expect(guard.attempts).toEqual([]);
  });

  it('saves crash reports locally without uploading even when consent is enabled', async () => {
    setEnabled(true);
    const res = await reportCrash({
      repo: 'monoes/monomind',
      title: `offline crash test ${Date.now()}`,
      body: 'stack trace',
    });
    expect(res.status).toBe('saved-locally');
    expect(res.path).toBeTruthy();
    expect(res.message).toMatch(/MONOMIND_OFFLINE|offline/i);
    expect(guard.attempts).toEqual([]);
  });

  it('disables auto-install and rejects explicit optional-dep, Chrome, and model downloads', async () => {
    const env = { ...process.env, MONOMIND_OFFLINE: '1', MONOMIND_HOME: makeTempDir('deps-home') };
    expect(autoInstallDisabled(env)).toBe(true);

    await expect(
      ensureOptionalDependency('@puppeteer/browsers', {
        env,
        requested: true,
        intoCache: true,
        resolveOwn: () => {
          throw Object.assign(new Error("Cannot find package '@puppeteer/browsers'"), {
            code: 'ERR_MODULE_NOT_FOUND',
          });
        },
      }),
    ).rejects.toThrow(/MONOMIND_OFFLINE/);

    await expect(
      ensureManagedChrome({
        env,
        loadBrowsers: async () => ({
          Browser: { CHROME: 'chrome' },
          detectBrowserPlatform: () => 'mac_arm',
          computeExecutablePath: () => join(env.MONOMIND_HOME, 'missing-chrome'),
          install: async () => {
            throw new Error('must not download');
          },
        }),
      }),
    ).rejects.toThrow(/MONOMIND_OFFLINE/);

    const depsInstall = depsCommand.subcommands?.find((c) => c.name === 'install');
    const depsRes = await depsInstall!.action!({
      args: [],
      flags: { _: [] },
      cwd: scratch,
      interactive: false,
    });
    expect(depsRes?.success).toBe(false);

    await expect(provisionModel(() => {}, env)).rejects.toThrow(/MONOMIND_OFFLINE/);
    await expect(provisionRerankerHead(() => {})).rejects.toThrow(/MONOMIND_OFFLINE/);
    await expect(downloadReranker()).rejects.toThrow(/MONOMIND_OFFLINE/);

    const step = await runEmbeddingsStep('Xenova/all-MiniLM-L6-v2', {
      writeConfig: async () => ({ success: true }),
      downloadModel: async () => {
        throw new Error('should not call downloadModel offline');
      },
      downloadReranker: async () => {
        throw new Error('should not call downloadReranker offline');
      },
    });
    expect(step.modelReady).toBe(false);
    expect(guard.attempts).toEqual([]);
  });

  it('blocks download-embeddings CLI command with a message naming MONOMIND_OFFLINE', async () => {
    const errChunks: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
      errChunks.push(String(chunk));
      return true;
    });
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`process.exit:${code ?? 0}`);
    }) as never);

    await expect(new CLI({ interactive: false }).run(['download-embeddings'])).rejects.toThrow(
      'process.exit:1',
    );
    expect(errChunks.join('')).toMatch(/MONOMIND_OFFLINE/);
    expect(guard.attempts).toEqual([]);
  });

  it('blocks remote Jev decision providers while allowing localhost providers', async () => {
    const jevProviders = req(join(REPO_ROOT, '.claude', 'helpers', 'jev-providers.cjs'));
    const home = makeTempDir('jev-home');
    const cwd = makeTempDir('jev-proj');
    const storeFile = join(cwd, '.monomind', 'decision-providers.json');
    mkdirSync(dirname(storeFile), { recursive: true });
    writeFileSync(
      storeFile,
      JSON.stringify({
        providers: [
          {
            name: 'remote-oa',
            kind: 'openai',
            baseUrl: 'https://api.openai.com',
            model: 'gpt-4o-mini',
          },
          { name: 'local-jev', kind: 'systemone', baseUrl: 'http://127.0.0.1:4321' },
        ],
      }),
    );

    const env = {
      HOME: home,
      MONOMIND_OFFLINE: '1',
      TYPESAFE_API_KEY: 'sk-test',
      MONOMIND_JEV_HOSTED: '1',
      MONOMIND_JEV_URL: 'https://jev.remote.example',
    };
    const resolved = jevProviders.resolveProviders(env, { cwd });
    expect(resolved.map((p: { name: string }) => p.name)).toEqual(['local-jev']);

    await expect(
      jevProviders.postJson(
        { name: 'remote-oa', baseUrl: 'https://api.openai.com' },
        'https://api.openai.com/v1/chat/completions',
        {},
        {},
        1000,
      ),
    ).rejects.toThrow(/MONOMIND_OFFLINE/);

    const { runTest } = await import('../commands/decision-providers.js');
    const jevMod = req(join(REPO_ROOT, '.claude', 'helpers', 'jev-picker.cjs'));
    const testRes = await runTest({ name: 'remote-oa' }, { jev: jevMod, env, cwd });
    expect(testRes.success).toBe(false);
    expect(testRes.message).toMatch(/MONOMIND_OFFLINE/);

    const understandLlm = await import('../../scripts/understand-analyze-llm.mjs');
    await expect(understandLlm.callClaudeViaApi('sys', 'user')).rejects.toThrow(/MONOMIND_OFFLINE/);
    expect(guard.attempts).toEqual([]);
  });

  it('blocks monoes.me dashboard connect/upload and MCP proxy while offline', async () => {
    const monomindHome = makeTempDir('monoes-home');
    let statusCode = 0;
    let body = '';
    const fakeRes = {
      writeHead(code: number) {
        statusCode = code;
      },
      end(chunk: string) {
        body = chunk;
      },
    };
    await handleMonoesRoutes(
      { method: 'POST', url: '/api/monoes/connect' },
      fakeRes,
      '/api/monoes/connect',
      null,
      { MONOMIND_HOME: monomindHome, dashboardPort: 4242, projectDir: monomindHome },
    );
    expect(statusCode).toBe(503);
    expect(body).toMatch(/MONOMIND_OFFLINE/);

    let proxyStderr = '';
    let exitCode: number | undefined;
    await runMonoesProxy({
      monomindHome,
      stderr: { write: (s: string) => ((proxyStderr += s), true) } as never,
      exit: (c: number) => {
        exitCode = c;
      },
    });
    expect(exitCode).toBe(1);
    expect(proxyStderr).toMatch(/MONOMIND_OFFLINE/);
    expect(guard.attempts).toEqual([]);
  });

  it('refuses monograph wiki --llm in offline mode naming MONOMIND_OFFLINE', async () => {
    const cwd = makeTempDir('wiki');
    const res = await wikiCommand.action!({
      args: [],
      flags: { _: [], path: cwd, llm: true },
      cwd,
      interactive: false,
    });
    expect(res?.success).toBe(false);
    expect(res?.message ?? '').toMatch(/MONOMIND_OFFLINE/);
    expect(guard.attempts).toEqual([]);
  });

  it('skips session-restore npx self-heal and npm view update check when offline', async () => {
    const cwd = makeTempDir('session-restore');
    mkdirSync(join(cwd, '.monomind'), { recursive: true });
    writeFileSync(
      join(cwd, '.monomind', 'helpers-version.json'),
      JSON.stringify({ version: '2.34.0' }),
    );
    mkdirSync(join(cwd, 'packages', '@monomind', 'cli'), { recursive: true });
    writeFileSync(
      join(cwd, 'packages', '@monomind', 'cli', 'package.json'),
      JSON.stringify({ name: 'consumer-app', version: '1.0.0' }),
    );

    const cp = req('node:child_process');
    const spawned: string[] = [];
    const origSpawn = cp.spawn;
    cp.spawn = (cmd: string, args: string[]) => {
      spawned.push(`${cmd} ${(args || []).join(' ')}`);
      return { on() {}, unref() {}, stdout: { on() {} } };
    };
    try {
      const handler = req(
        join(REPO_ROOT, '.claude', 'helpers', 'handlers', 'session-restore-handler.cjs'),
      );
      await handler.handleRestore({
        hookInput: {},
        session: { restore: () => true },
        CWD: cwd,
        helpersDir: join(REPO_ROOT, '.claude', 'helpers'),
        runWithTimeout: async (fn: () => unknown) => fn(),
        _autoIndexKnowledge: () => 0,
        _buildKnowledgeSearchFn: () => null,
        getMonographSuggestions: () => null,
      });
    } finally {
      cp.spawn = origSpawn;
    }
    const networkSpawns = spawned.filter((s) => s.startsWith('npx ') || s.startsWith('npm view'));
    expect(networkSpawns).toEqual([]);
    expect(guard.attempts).toEqual([]);
  });
});

describe('CLI startup offline notice', () => {
  const cliBin = join(CLI_ROOT, 'bin', 'cli.js');

  it('prints the offline line on stderr for normal commands, never with --json or --quiet', () => {
    const run = (args: string[], input?: string) => {
      const home = makeTempDir('notice');
      const cwd = makeTempDir('notice-cwd');
      return spawnSync(process.execPath, [cliBin, ...args], {
        cwd,
        input,
        encoding: 'utf-8',
        env: {
          ...process.env,
          HOME: home,
          XDG_CONFIG_HOME: join(home, '.config'),
          XDG_DATA_HOME: join(home, '.local', 'share'),
          XDG_STATE_HOME: join(home, '.local', 'state'),
          XDG_CACHE_HOME: join(home, '.cache'),
          MONOMIND_OFFLINE: '1',
        },
      });
    };

    const normal = run(['doctor', '-c', 'node']);
    expect(normal.stderr).toContain('offline mode: monomind makes no network requests of its own');
    expect(normal.stdout).not.toContain(
      'offline mode: monomind makes no network requests of its own',
    );

    const json = run(['doctor', '-c', 'node', '--json']);
    expect(json.stderr).not.toContain(
      'offline mode: monomind makes no network requests of its own',
    );
    expect(() => JSON.parse(json.stdout)).not.toThrow();

    const quiet = run(['doctor', '-c', 'node', '--quiet']);
    expect(quiet.stderr).not.toContain(
      'offline mode: monomind makes no network requests of its own',
    );

    // MCP stdio mode: stdout must carry only valid JSON-RPC
    const mcp = run(
      ['mcp', 'start'],
      `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } } })}\n`,
    );
    const lines = mcp.stdout.trim().split('\n').filter(Boolean);
    expect(lines.length).toBeGreaterThanOrEqual(1);
    for (const line of lines) expect(() => JSON.parse(line)).not.toThrow();
    expect(mcp.stdout).not.toContain('offline mode');
  });
});
