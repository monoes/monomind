/**
 * Offline mode tests for OTLP exporter, /api/monoes/status .mcp.json safety,
 * npm audit skipping in security scan / analyze deps, org stale-base fetch,
 * and CLI `--config <file>` with `"offline": true`.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { CLI } from '../cli-app.js';
import { depsCommand as analyzeDepsCommand } from '../commands/analyze-imports.js';
import { scanCommand as securityScanCommand } from '../commands/security-scan-commands.js';
import { installNetworkGuard, type NetworkGuard } from '../knowledge/eval/network-guard.js';
import { checkStaleBase } from '../orgrt/stale-base.js';
import {
  getSharedOtelExporter,
  OtlpSpanExporter,
  resetSharedOtelExporter,
} from '../telemetry/otel-exporter.js';
import { handleMonoesRoutes } from '../ui/routes-monoes.mjs';
import { isOffline } from '../utils/offline.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI_ROOT = join(__dirname, '..', '..');
const CLI_BIN = join(CLI_ROOT, 'bin', 'cli.js');

const scratch = mkdtempSync(join(tmpdir(), 'monomind-offline-runtime-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function makeTempDir(label: string): string {
  return mkdtempSync(join(scratch, `${label}-`));
}

function makeFakeBin(dir: string, name: string, logFile: string): void {
  const target = join(dir, name);
  writeFileSync(target, `#!/bin/sh\necho "${name} $*" >> "${logFile}"\nexit 0\n`, 'utf-8');
  chmodSync(target, 0o755);
}

describe('offline guards: OTLP exporter (item 4)', () => {
  let guard: NetworkGuard;

  afterEach(() => {
    guard?.release();
    resetSharedOtelExporter();
  });

  it('sends nothing to a non-localhost collector when offline', async () => {
    guard = installNetworkGuard();
    const env: NodeJS.ProcessEnv = {
      MONOMIND_OFFLINE: '1',
      MONOMIND_OTLP_ENDPOINT: 'https://otel.remote.example.test',
    };
    expect(getSharedOtelExporter(env)).toBeNull();

    const exporter = new OtlpSpanExporter({
      endpoint: 'https://otel.remote.example.test',
      flushIntervalMs: 0,
      env,
    });
    exporter.record({
      traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
      spanId: '00f067aa0ba902b7',
      name: 'test.span',
      kind: 1,
      startTimeUnixNano: '1000',
      endTimeUnixNano: '2000',
      attributes: [],
    });
    await exporter.flush();
    await exporter.shutdown();
    expect(guard.attempts).toEqual([]);
  });

  it('still sends spans to a localhost collector when offline', async () => {
    let received = 0;
    const srv = createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        received++;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{}');
      });
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    const { port } = srv.address() as AddressInfo;
    try {
      const env: NodeJS.ProcessEnv = {
        MONOMIND_OFFLINE: '1',
        MONOMIND_OTLP_ENDPOINT: `http://127.0.0.1:${port}`,
      };
      const exporter = new OtlpSpanExporter({
        endpoint: `http://127.0.0.1:${port}`,
        flushIntervalMs: 0,
        env,
      });
      exporter.record({
        traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
        spanId: '00f067aa0ba902b7',
        name: 'local.span',
        kind: 1,
        startTimeUnixNano: '1000',
        endTimeUnixNano: '2000',
        attributes: [],
      });
      await exporter.flush();
      await exporter.shutdown();
      expect(received).toBe(1);
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });
});

describe('offline guards: GET /api/monoes/status preserves .mcp.json (item 5)', () => {
  const savedOffline = process.env.MONOMIND_OFFLINE;

  afterEach(() => {
    if (savedOffline === undefined) delete process.env.MONOMIND_OFFLINE;
    else process.env.MONOMIND_OFFLINE = savedOffline;
  });

  it.each(['variable', 'project config'])(
    'does not rewrite .mcp.json when an expired token cannot be refreshed offline (%s)',
    async (by) => {
      if (by === 'variable') process.env.MONOMIND_OFFLINE = '1';
      else delete process.env.MONOMIND_OFFLINE;
      const guard = installNetworkGuard();
      try {
        const mHome = makeTempDir('monoes-home');
        const pDir = makeTempDir('monoes-proj');
        if (by === 'project config')
          writeFileSync(join(pDir, 'monomind.config.json'), JSON.stringify({ offline: true }));
        mkdirSync(join(mHome, '.monomind'), { recursive: true });
        writeFileSync(
          join(mHome, '.monomind', 'monoes-connection.json'),
          JSON.stringify({
            accessToken: /* value */ 'expired-fixture',
            refreshToken: /* value */ 'refresh-fixture',
            clientId: 'cid-1',
            expiresAt: Date.now() - 60_000,
            connectedUsername: 'alice',
          }),
        );
        const originalMcp = JSON.stringify(
          {
            mcpServers: {
              monomind: { command: 'monomind', args: ['mcp', 'start'] },
              monoes: { command: 'npx', args: ['-y', 'monomind@latest', 'mcp', 'monoes-proxy'] },
            },
          },
          null,
          2,
        );
        const mcpPath = join(pDir, '.mcp.json');
        writeFileSync(mcpPath, originalMcp);

        let status = 0;
        await handleMonoesRoutes(
          { method: 'GET', url: '/api/monoes/status' },
          {
            writeHead(code: number) {
              status = code;
            },
            end() {},
          },
          '/api/monoes/status',
          null,
          { MONOMIND_HOME: mHome, dashboardPort: 4242, projectDir: pDir },
        );

        expect(status).toBe(200);
        expect(readFileSync(mcpPath, 'utf-8')).toBe(originalMcp);
        expect(guard.attempts).toEqual([]);
      } finally {
        guard.release();
      }
    },
  );
});

describe('offline guards: npm audit skipped in security scan and analyze deps (item 7)', () => {
  const savedOffline = process.env.MONOMIND_OFFLINE;
  const savedPath = process.env.PATH;

  afterEach(() => {
    if (savedOffline === undefined) delete process.env.MONOMIND_OFFLINE;
    else process.env.MONOMIND_OFFLINE = savedOffline;
    process.env.PATH = savedPath;
    vi.restoreAllMocks();
  });

  it('skips npm audit in security scan --type deps and says so when offline', async () => {
    process.env.MONOMIND_OFFLINE = '1';
    const binDir = makeTempDir('sec-bin');
    const projDir = makeTempDir('sec-proj');
    const logFile = join(projDir, 'npm.log');
    makeFakeBin(binDir, 'npm', logFile);
    writeFileSync(
      join(projDir, 'package.json'),
      JSON.stringify({ name: 'demo', version: '1.0.0' }),
    );
    process.env.PATH = `${binDir}:${savedPath ?? ''}`;

    const chunks: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((c: string | Uint8Array) => {
      chunks.push(String(c));
      return true;
    });
    vi.spyOn(process.stderr, 'write').mockImplementation((c: string | Uint8Array) => {
      chunks.push(String(c));
      return true;
    });

    const origCwd = process.cwd();
    process.chdir(projDir);
    try {
      await securityScanCommand.action!({
        args: [],
        flags: { _: [], type: 'deps', target: '.' },
        cwd: projDir,
        interactive: false,
      });
    } finally {
      process.chdir(origCwd);
    }

    const logged = existsSync(logFile) ? readFileSync(logFile, 'utf-8') : '';
    expect(logged).toBe('');
    expect(chunks.join('')).toMatch(/npm audit.*offline|offline.*npm audit/i);
    expect(chunks.join('')).toMatch(/coverage was INCOMPLETE/);
    expect(chunks.join('')).not.toMatch(/No security issues found!/);
  });

  it('skips npm audit in analyze deps --security and says so when offline', async () => {
    process.env.MONOMIND_OFFLINE = '1';
    const binDir = makeTempDir('ana-bin');
    const projDir = makeTempDir('ana-proj');
    const logFile = join(projDir, 'npm.log');
    makeFakeBin(binDir, 'npm', logFile);
    writeFileSync(
      join(projDir, 'package.json'),
      JSON.stringify({ name: 'demo', version: '1.0.0' }),
    );
    process.env.PATH = `${binDir}:${savedPath ?? ''}`;

    const chunks: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((c: string | Uint8Array) => {
      chunks.push(String(c));
      return true;
    });
    vi.spyOn(process.stderr, 'write').mockImplementation((c: string | Uint8Array) => {
      chunks.push(String(c));
      return true;
    });

    const origCwd = process.cwd();
    process.chdir(projDir);
    try {
      await analyzeDepsCommand.action!({
        args: [],
        flags: { _: [], security: true },
        cwd: projDir,
        interactive: false,
      });
    } finally {
      process.chdir(origCwd);
    }

    const logged = existsSync(logFile) ? readFileSync(logFile, 'utf-8') : '';
    expect(logged).toBe('');
    expect(chunks.join('')).toMatch(/npm audit.*offline|offline.*npm audit/i);
  });
});

describe('offline guards: orgrt/stale-base.ts skips git fetch (item 8)', () => {
  const savedOffline = process.env.MONOMIND_OFFLINE;

  afterEach(() => {
    if (savedOffline === undefined) delete process.env.MONOMIND_OFFLINE;
    else process.env.MONOMIND_OFFLINE = savedOffline;
  });

  it('skips git fetch when offline and relies only on local tracking refs', () => {
    const dir = makeTempDir('stale-offline');
    const bare = join(dir, 'origin.git');
    const peer = join(dir, 'peer');
    const local = join(dir, 'local');
    const runGit = (cwd: string, ...args: string[]) =>
      execFileSync(
        'git',
        [
          '-c',
          'user.name=t',
          '-c',
          'user.email=t@example.invalid',
          '-c',
          'commit.gpgsign=false',
          ...args,
        ],
        { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
      ).trim();

    mkdirSync(bare);
    runGit(bare, 'init', '--bare', '-q', '-b', 'main');
    runGit(dir, 'clone', '-q', bare, peer);
    runGit(peer, 'commit', '-q', '--allow-empty', '-m', 'c1');
    runGit(peer, 'push', '-q', '-u', 'origin', 'main');
    runGit(dir, 'clone', '-q', bare, local);

    for (let i = 2; i <= 4; i++) {
      runGit(peer, 'commit', '-q', '--allow-empty', '-m', `c${i}`);
    }
    runGit(peer, 'push', '-q', 'origin', 'main');

    process.env.MONOMIND_OFFLINE = '1';
    expect(checkStaleBase(local, 2)).toBeNull();
    expect(runGit(local, 'rev-list', '--count', 'HEAD..@{upstream}')).toBe('0');
  });
});

describe('offline guards: --config <file> with {"offline": true} (item 9)', () => {
  const savedOffline = process.env.MONOMIND_OFFLINE;

  afterEach(() => {
    if (savedOffline === undefined) delete process.env.MONOMIND_OFFLINE;
    else process.env.MONOMIND_OFFLINE = savedOffline;
    vi.restoreAllMocks();
  });

  it('honours --config <file> containing {"offline": true} before the first isOffline() call', async () => {
    delete process.env.MONOMIND_OFFLINE;
    const home = makeTempDir('cfg-home');
    const cwd = makeTempDir('cfg-cwd');
    const cfgFile = join(cwd, 'custom.json');
    writeFileSync(cfgFile, JSON.stringify({ offline: true }));

    expect(isOffline({ env: {}, cwd, home, configPath: cfgFile })).toBe(true);

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: home,
      XDG_CONFIG_HOME: join(home, '.config'),
      XDG_DATA_HOME: join(home, '.local', 'share'),
      XDG_STATE_HOME: join(home, '.local', 'state'),
      XDG_CACHE_HOME: join(home, '.cache'),
    };
    delete env.MONOMIND_OFFLINE;
    delete env.MONOMIND_HOME;
    delete env.MONOMIND_CONFIG;

    const docRes = spawnSync(
      process.execPath,
      [CLI_BIN, '--config', cfgFile, 'doctor', '-c', 'node'],
      {
        cwd,
        encoding: 'utf-8',
        env,
      },
    );
    expect(docRes.stderr).toContain('offline mode: monomind makes no network requests of its own');

    const errChunks: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((c: string | Uint8Array) => {
      errChunks.push(String(c));
      return true;
    });
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`process.exit:${code ?? 0}`);
    }) as never);
    await expect(
      new CLI({ interactive: false }).run(['--config', cfgFile, 'download-embeddings']),
    ).rejects.toThrow('process.exit:1');
    expect(errChunks.join('')).toMatch(/MONOMIND_OFFLINE/);
    expect(isOffline({ env: {}, cwd, home })).toBe(false);
  });

  it.each([
    [true, '1'],
    [false, '0'],
  ])(
    'hands the --config answer (offline: %s) to other packages, then puts the variable back',
    async (offline, seen) => {
      process.env.MONOMIND_OFFLINE = '';
      const cwd = makeTempDir('cfg-hand-over');
      writeFileSync(join(cwd, 'monomind.config.json'), JSON.stringify({ offline: true }));
      const cfgFile = join(cwd, 'custom.json');
      writeFileSync(cfgFile, JSON.stringify({ offline }));
      const during: (string | undefined)[] = [];
      const note = () => {
        during.push(process.env.MONOMIND_OFFLINE);
        return true;
      };
      vi.spyOn(process.stdout, 'write').mockImplementation(note);
      vi.spyOn(process.stderr, 'write').mockImplementation(note);
      vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
        throw new Error(`process.exit:${code ?? 0}`);
      }) as never);
      const origCwd = process.cwd();
      process.chdir(cwd);
      try {
        await new CLI({ interactive: false })
          .run(['--config', cfgFile, 'doctor', '-c', 'node'])
          .catch(() => {});
      } finally {
        process.chdir(origCwd);
      }
      expect(during).toContain(seen);
      expect(process.env.MONOMIND_OFFLINE).toBe('');
    },
  );
});
