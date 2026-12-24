/**
 * Offline mode tests for embedding loaders (transformers-loader, model-download,
 * memory-bridge-backend, routing/embedder, memory/local-embedder), control-start
 * autostart hook, and git hooks (pre-commit, post-commit, init generators).
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTransformersEmbedder } from '@monoes/monograph';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { generatePostCommitHook, generatePreCommitHook } from '../init/helpers-core-scripts.js';
import { installNetworkGuard, type NetworkGuard } from '../knowledge/eval/network-guard.js';
import { canAutoProvisionEmbeddingModel, loadLocalEmbedder } from '../memory/local-embedder.js';
import { downloadEmbeddingModel } from '../memory/memory-bridge-backend.js';
import { createSemanticRouting } from '../routing/embedder.js';
import { downloadEmbeddingModels } from '../routing/model-download.js';
import { dependencyDir, OPTIONAL_DEPENDENCIES } from '../utils/optional-deps.js';
import { loadTransformers, resetTransformersLoader } from '../utils/transformers-loader.js';
import { notFound } from './fixtures/optional-deps-fixture.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI_ROOT = join(__dirname, '..', '..');
const REPO_ROOT = join(CLI_ROOT, '..', '..', '..');

const scratch = mkdtempSync(join(tmpdir(), 'monomind-offline-emb-hooks-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function makeTempDir(label: string): string {
  return mkdtempSync(join(scratch, `${label}-`));
}

function makeFakeBin(dir: string, name: string, logFile: string, body?: string): void {
  const script = body ?? `#!/bin/sh\necho "${name} $*" >> "${logFile}"\nexit 0\n`;
  const target = join(dir, name);
  writeFileSync(target, script, 'utf-8');
  chmodSync(target, 0o755);
}

describe('offline guards: embeddings & transformers-loader (items 1, 6, 10)', () => {
  // Install one guard before @huggingface/transformers loads (transformers.js
  // can retain the global fetch binding present at module load time).
  let guard: NetworkGuard;
  const savedOffline = process.env.MONOMIND_OFFLINE;

  beforeAll(() => {
    guard = installNetworkGuard();
  });

  afterAll(() => {
    guard.release();
  });

  beforeEach(() => {
    guard.attempts.length = 0;
    process.env.MONOMIND_OFFLINE = '1';
    resetTransformersLoader();
  });

  afterEach(() => {
    resetTransformersLoader();
    if (savedOffline === undefined) delete process.env.MONOMIND_OFFLINE;
    else process.env.MONOMIND_OFFLINE = savedOffline;
    vi.restoreAllMocks();
  });

  it('sets hf.env.allowRemoteModels = false when offline and restores it when online', async () => {
    const hfOffline = await loadTransformers({ install: false });
    expect(hfOffline.env.allowRemoteModels).toBe(false);

    delete process.env.MONOMIND_OFFLINE;
    const hfOnline = await loadTransformers({ install: false });
    expect(hfOnline.env.allowRemoteModels).not.toBe(false);

    process.env.MONOMIND_OFFLINE = '1';
    const hfOfflineAgain = await loadTransformers({ install: false });
    expect(hfOfflineAgain.env.allowRemoteModels).toBe(false);
    expect(guard.attempts).toEqual([]);
  });

  it('is online again after monograph used the same runtime while offline', async () => {
    const { env } = await loadTransformers({ install: false });
    const embedder = () => createTransformersEmbedder(async () => ({ env, pipeline: vi.fn() }));
    await embedder();
    delete process.env.MONOMIND_OFFLINE;
    await loadTransformers({ install: false });
    await embedder();
    expect(env.allowRemoteModels).not.toBe(false);
  });

  it('still allows cached models to load via pipeline when offline', async () => {
    const fakeHome = makeTempDir('cached-hf-home');
    const fakeEnv: NodeJS.ProcessEnv = { MONOMIND_OFFLINE: '1', MONOMIND_HOME: fakeHome };
    const name = '@huggingface/transformers';
    const version = OPTIONAL_DEPENDENCIES[name].version;
    const pkgDir = join(dependencyDir(name, fakeEnv), 'node_modules', name);
    mkdirSync(pkgDir, { recursive: true });
    const entrySrc = [
      'export const env = { cacheDir: "cached-models", allowRemoteModels: true };',
      'export async function pipeline(task, model, opts) {',
      '  if (env.allowRemoteModels !== false) throw new Error("expected allowRemoteModels=false");',
      '  return async () => ({ data: new Float32Array(384), task, model, opts });',
      '}',
    ].join('\n');
    writeFileSync(
      join(pkgDir, 'package.json'),
      JSON.stringify({ name, version, type: 'module', exports: './index.mjs' }),
    );
    writeFileSync(join(pkgDir, 'index.mjs'), entrySrc);
    const sha256 = createHash('sha256').update(entrySrc).digest('hex');

    const hf = await loadTransformers({
      install: false,
      ensure: {
        env: fakeEnv,
        resolveOwn: notFound,
        pins: { [name]: { version, entry: { file: 'index.mjs', sha256 } } },
      },
    });
    expect(hf.env.allowRemoteModels).toBe(false);
    const pipe = await hf.pipeline('feature-extraction', 'Snowflake/snowflake-arctic-embed-xs', {
      dtype: 'fp32',
    });
    const out = await pipe('cached query');
    expect(out.data).toBeInstanceOf(Float32Array);
    expect(guard.attempts).toEqual([]);
  });

  it('refuses downloadEmbeddingModels and downloadEmbeddingModel offline even when runtime is installed', async () => {
    await expect(downloadEmbeddingModels()).rejects.toThrow(/MONOMIND_OFFLINE/);
    await expect(downloadEmbeddingModel()).rejects.toThrow(/MONOMIND_OFFLINE/);
    expect(guard.attempts).toEqual([]);
  });

  it('routing/embedder.ts makes no outbound requests when offline and weights are missing', async () => {
    const emptyCache = makeTempDir('routing-cache');
    const hf = await loadTransformers({ install: false });
    const prevCacheDir = hf.env.cacheDir;
    hf.env.cacheDir = emptyCache;
    try {
      const routing = await createSemanticRouting([
        { name: 'debug', utterances: ['fix a failing test'] },
      ]);
      expect(routing).toBeNull();
      expect(guard.attempts).toEqual([]);
    } finally {
      hf.env.cacheDir = prevCacheDir;
    }
  });

  it('memory/local-embedder.ts blocks auto-provision offline (env and config) even outside VITEST', async () => {
    const emptyCache = makeTempDir('local-emb-cache');
    const cfgDir = makeTempDir('local-emb-cfg');
    writeFileSync(join(cfgDir, 'monomind.config.json'), JSON.stringify({ offline: true }));

    // Clear VITEST and CI so offline mode is what actually blocks auto-provision
    const envWithFlag: NodeJS.ProcessEnv = {
      MONOMIND_OFFLINE: '1',
      MONOMIND_HOME: makeTempDir('local-emb-home'),
    };
    expect(canAutoProvisionEmbeddingModel({ env: envWithFlag })).toBe(false);

    const envWithConfig: NodeJS.ProcessEnv = {
      MONOMIND_CWD: cfgDir,
      MONOMIND_HOME: makeTempDir('local-emb-home2'),
    };
    expect(canAutoProvisionEmbeddingModel({ env: envWithConfig })).toBe(false);

    const hf = await loadTransformers({ install: false });
    const prevCacheDir = hf.env.cacheDir;
    hf.env.cacheDir = emptyCache;
    try {
      await expect(loadLocalEmbedder({ ensure: { env: envWithFlag } })).rejects.toThrow(
        /model not on disk/i,
      );
      expect(guard.attempts).toEqual([]);
    } finally {
      hf.env.cacheDir = prevCacheDir;
    }
  });
});

describe('offline guards: control-start.cjs (item 2)', () => {
  it('skips autostart instead of falling back to npx when offline and no monomind is installed', () => {
    const binDir = makeTempDir('ctl-bin');
    const projDir = makeTempDir('ctl-proj');
    const homeDir = makeTempDir('ctl-home');
    const logFile = join(projDir, 'spawns.log');
    mkdirSync(join(projDir, '.monomind'), { recursive: true });

    makeFakeBin(binDir, 'npx', logFile);
    makeFakeBin(
      binDir,
      'npm',
      logFile,
      `#!/bin/sh\nif [ "$1" = "root" ] && [ "$2" = "-g" ]; then echo "${join(projDir, 'empty-global')}"; exit 0; fi\necho "npm $*" >> "${logFile}"\nexit 0\n`,
    );

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH ?? ''}`,
      HOME: homeDir,
      CLAUDE_PROJECT_DIR: projDir,
      MONOMIND_OFFLINE: '1',
      MONOMIND_DASHBOARD_AUTOSTART: '1',
      MONOMIND_CONTROL_PORT: '49321',
    };
    delete env.MONOMIND_CONTROL_NO_SPAWN;
    delete env.MONOMIND_HOOK_QUIET;

    const res = spawnSync(
      process.execPath,
      [join(REPO_ROOT, '.claude', 'helpers', 'control-start.cjs')],
      { cwd: projDir, encoding: 'utf-8', env },
    );

    expect(res.status).toBe(0);
    expect(res.stdout).toMatch(/skipping.*offline/i);
    expect(existsSync(join(projDir, '.monomind', 'control.json'))).toBe(false);
    const logged = existsSync(logFile) ? readFileSync(logFile, 'utf-8') : '';
    expect(logged).not.toContain('npx');
  });
});

describe('offline guards: git hooks pre-commit and post-commit (item 3)', () => {
  it.each(['1', 'true', ' 1 '])(
    'skips npx in shipped and generated pre-commit/post-commit hooks when MONOMIND_OFFLINE=%s',
    (offlineVal) => {
      const binDir = makeTempDir('hook-bin');
      const repoDir = makeTempDir('hook-repo');
      const logFile = join(repoDir, 'npx.log');
      makeFakeBin(binDir, 'npx', logFile);

      execFileSync('git', ['init', '-q'], { cwd: repoDir });
      execFileSync('git', ['config', 'user.email', 'test@example.invalid'], { cwd: repoDir });
      execFileSync('git', ['config', 'user.name', 'test'], { cwd: repoDir });
      writeFileSync(join(repoDir, 'index.ts'), 'export const x = 1;\n');
      execFileSync('git', ['add', 'index.ts'], { cwd: repoDir });

      const env = {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH ?? ''}`,
        MONOMIND_OFFLINE: offlineVal,
      };

      const preRes = spawnSync('bash', [join(REPO_ROOT, '.claude', 'helpers', 'pre-commit')], {
        cwd: repoDir,
        encoding: 'utf-8',
        env,
      });
      expect(preRes.status).toBe(0);

      const genPre = join(repoDir, 'gen-pre-commit');
      writeFileSync(genPre, generatePreCommitHook(), 'utf-8');
      const genPreRes = spawnSync('bash', [genPre], { cwd: repoDir, encoding: 'utf-8', env });
      expect(genPreRes.status).toBe(0);

      execFileSync('git', ['commit', '-q', '--no-verify', '-m', 'init'], { cwd: repoDir });

      const postRes = spawnSync('bash', [join(REPO_ROOT, '.claude', 'helpers', 'post-commit')], {
        cwd: repoDir,
        encoding: 'utf-8',
        env,
      });
      expect(postRes.status).toBe(0);

      const genPost = join(repoDir, 'gen-post-commit');
      writeFileSync(genPost, generatePostCommitHook(), 'utf-8');
      const genPostRes = spawnSync('bash', [genPost], { cwd: repoDir, encoding: 'utf-8', env });
      expect(genPostRes.status).toBe(0);

      const logged = existsSync(logFile) ? readFileSync(logFile, 'utf-8') : '';
      expect(logged).toBe('');
    },
  );
});
