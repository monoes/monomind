/**
 * Tests for .claude/helpers/utils/monograph-resolve.cjs (#328): where the hooks
 * find @monoes/monograph, how they rebuild with it, and what they say when
 * they can't.
 */

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const MOD_PATH = path.resolve(__dirname, '../../.claude/helpers/utils/monograph-resolve.cjs');

function loadMod() {
  delete require.cache[MOD_PATH];
  return require(MOD_PATH);
}

// A fake @monoes/monograph whose buildAsync runs `body`.
function fakeMonograph(pkgDir, { version = '1.0.0', body = '' } = {}) {
  fs.mkdirSync(path.join(pkgDir, 'dist', 'src'), { recursive: true });
  fs.writeFileSync(
    path.join(pkgDir, 'package.json'),
    JSON.stringify({
      name: '@monoes/monograph',
      version,
      type: 'module',
      exports: { '.': { import: './dist/src/index.js' } },
    }),
  );
  fs.writeFileSync(
    path.join(pkgDir, 'dist', 'src', 'index.js'),
    `export async function buildAsync(dir) {${body}}\n`,
  );
  return path.join(pkgDir, 'dist', 'src', 'index.js');
}

function waitFor(pred, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (pred()) return true;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
  }
  return pred();
}

function git(cwd, ...args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
}

// A git repo whose monograph.db records the first commit, `extra` commits ago.
function staleGraphRepo(dir, extra) {
  git(dir, 'init', '-q');
  git(
    dir,
    '-c',
    'user.name=t',
    '-c',
    'user.email=t@t',
    'commit',
    '-q',
    '--allow-empty',
    '-m',
    'c0',
  );
  const first = git(dir, 'rev-parse', 'HEAD');
  for (let i = 0; i < extra; i++) {
    git(
      dir,
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@t',
      'commit',
      '-q',
      '--allow-empty',
      '-m',
      `c${i + 1}`,
    );
  }
  const { DatabaseSync } = require('node:sqlite');
  fs.mkdirSync(path.join(dir, '.monomind'), { recursive: true });
  const db = new DatabaseSync(path.join(dir, '.monomind', 'monograph.db'));
  db.exec('CREATE TABLE index_meta (key TEXT PRIMARY KEY, value TEXT)');
  db.prepare("INSERT INTO index_meta VALUES ('last_commit_hash', ?)").run(first);
  db.close();
  return first;
}

const NOWHERE = { globalRoot: null, npxCacheDir: '/nonexistent-npx-cache', pathEnv: '' };

// Wait for detached rebuilds to exit so removing `tmp` can't race their last
// writes (rebuild-status.json, build.log). Polls asynchronously so this
// process can reap them.
async function waitForExit(pids, ms = 10000) {
  const end = Date.now() + ms;
  for (const pid of pids) {
    while (Date.now() < end) {
      try {
        process.kill(pid, 0);
      } catch {
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
  }
}

let tmp;
let project;
let children;
beforeEach(() => {
  children = [];
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mg-resolve-'));
  project = path.join(tmp, 'project');
  fs.mkdirSync(project, { recursive: true });
});
afterEach(async () => {
  await waitForExit(children);
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('resolveMonographEntry', () => {
  it('finds a global npm install and returns an absolute entry path', () => {
    const globalRoot = path.join(tmp, 'global');
    const entry = fakeMonograph(path.join(globalRoot, '@monoes', 'monograph'));
    const hit = loadMod().resolveMonographEntry(project, { ...NOWHERE, globalRoot });
    expect(hit.source).toBe('global');
    expect(hit.entry).toBe(entry);
    expect(path.isAbsolute(hit.entry)).toBe(true);
  });

  it('finds the copy bundled with a global monomind CLI', () => {
    const globalRoot = path.join(tmp, 'global');
    const entry = fakeMonograph(
      path.join(globalRoot, 'monomind', 'node_modules', '@monoes', 'monograph'),
    );
    const hit = loadMod().resolveMonographEntry(project, { ...NOWHERE, globalRoot });
    expect(hit).toMatchObject({ source: 'global', entry });
  });

  it('finds the newest copy in the npx cache the MCP server uses', () => {
    const cache = path.join(tmp, 'npm-cache');
    fakeMonograph(path.join(cache, '_npx', 'aaa', 'node_modules', '@monoes', 'monograph'), {
      version: '1.5.0',
    });
    const newer = fakeMonograph(
      path.join(cache, '_npx', 'bbb', 'node_modules', '@monoes', 'monograph'),
      { version: '1.10.2' },
    );
    const hit = loadMod().resolveMonographEntry(project, { ...NOWHERE, npxCacheDir: cache });
    expect(hit).toMatchObject({ source: 'npx', entry: newer, version: '1.10.2' });
  });

  it('prefers the project install over global and npx copies', () => {
    const globalRoot = path.join(tmp, 'global');
    fakeMonograph(path.join(globalRoot, '@monoes', 'monograph'));
    const local = fakeMonograph(path.join(project, 'node_modules', '@monoes', 'monograph'));
    const hit = loadMod().resolveMonographEntry(project, { ...NOWHERE, globalRoot });
    expect(hit).toMatchObject({ source: 'local', entry: local });
  });

  it('ignores a dist/src/index.js that is not @monoes/monograph', () => {
    fs.mkdirSync(path.join(project, 'dist', 'src'), { recursive: true });
    fs.writeFileSync(path.join(project, 'dist', 'src', 'index.js'), 'export {}\n');
    fs.writeFileSync(path.join(project, 'package.json'), '{"name":"my-app"}');
    expect(loadMod().resolveMonographEntry(project, NOWHERE)).toBeNull();
  });

  it('returns null when nothing resolves', () => {
    expect(loadMod().resolveMonographEntry(project, NOWHERE)).toBeNull();
  });
});

// #415: the prompt hook resolves on every prompt; `npm root -g` must not be
// spawned while a fresh cached answer exists.
describe('npmGlobalRoot cache', () => {
  const childProcess = require('node:child_process');
  let home;
  let cacheFile;
  let spawnSpy;
  beforeEach(() => {
    home = path.join(tmp, 'mm-home');
    cacheFile = path.join(home, 'cache', 'npm-root-g.json');
    vi.stubEnv('MONOMIND_HOME', home);
    vi.stubEnv('npm_config_prefix', '');
    spawnSpy = vi.spyOn(childProcess, 'execSync');
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });
  const key = () => [process.execPath, '', process.env.PATH || ''].join('|');
  const writeCache = (rec) => {
    fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
    fs.writeFileSync(cacheFile, JSON.stringify(rec));
  };

  it('uses a fresh cached root without spawning npm', () => {
    const root = path.join(tmp, 'global');
    fs.mkdirSync(root, { recursive: true });
    writeCache({ key: key(), root, at: Date.now() });
    const entry = fakeMonograph(path.join(root, '@monoes', 'monograph'));
    const hit = loadMod().resolveMonographEntry(project, { npxCacheDir: '/nonexistent-npx-cache' });
    expect(hit).toMatchObject({ source: 'global', entry });
    expect(spawnSpy).not.toHaveBeenCalled();
  });

  it('asks npm once on a miss and caches the answer for the next process', () => {
    const root = path.join(tmp, 'global');
    fs.mkdirSync(root, { recursive: true });
    spawnSpy.mockReturnValue(`${root}\n`);
    expect(loadMod().npmGlobalRoot()).toBe(root);
    expect(spawnSpy).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fs.readFileSync(cacheFile, 'utf-8'))).toMatchObject({ root });
    expect(loadMod().npmGlobalRoot()).toBe(root);
    expect(spawnSpy).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['expired', (root) => ({ key: key(), root, at: Date.now() - 25 * 3600 * 1000 })],
    [
      'for another node binary',
      (root) => ({ key: key().replace(process.execPath, '/other/node'), root, at: Date.now() }),
    ],
    [
      'pointing at a removed directory',
      (root) => ({ key: key(), root: `${root}-gone`, at: Date.now() }),
    ],
  ])('asks npm again when the cached root is %s', (_label, rec) => {
    const root = path.join(tmp, 'global');
    fs.mkdirSync(root, { recursive: true });
    writeCache(rec(root));
    spawnSpy.mockReturnValue(`${root}\n`);
    expect(loadMod().npmGlobalRoot()).toBe(root);
    expect(spawnSpy).toHaveBeenCalledTimes(1);
  });
});

describe('startRebuild', () => {
  it('imports the resolved copy by absolute URL, then removes the lock', () => {
    const marker = path.join(tmp, 'built');
    const globalRoot = path.join(tmp, 'global');
    fakeMonograph(path.join(globalRoot, '@monoes', 'monograph'), {
      body: `(await import('node:fs')).writeFileSync(${JSON.stringify(marker)}, dir);`,
    });
    const mod = loadMod();
    const resolved = mod.resolveMonographEntry(project, { ...NOWHERE, globalRoot });
    const lockPath = path.join(project, '.monomind', 'graph', '.rebuild-lock');
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
    fs.writeFileSync(lockPath, String(process.pid));
    const r = mod.startRebuild(project, { resolved, lockPath });
    children.push(r.pid);
    expect(r.mode).toBe('module');
    expect(waitFor(() => fs.existsSync(marker))).toBe(true);
    expect(fs.readFileSync(marker, 'utf-8')).toBe(project);
    expect(waitFor(() => !fs.existsSync(lockPath))).toBe(true);
    expect(waitFor(() => mod.readRebuildStatus(project)?.ok === true)).toBe(true);
  });

  it('falls back to `monomind monograph build` when no package resolves', () => {
    const argsFile = path.join(tmp, 'cli-args');
    const bin = path.join(project, 'node_modules', '.bin', 'monomind');
    fs.mkdirSync(path.dirname(bin), { recursive: true });
    fs.writeFileSync(bin, `#!/bin/sh\necho "$@" > ${JSON.stringify(argsFile)}\n`);
    fs.chmodSync(bin, 0o755);
    const r = loadMod().startRebuild(project, { resolved: null });
    children.push(r.pid);
    expect(r.mode).toBe('cli');
    expect(
      waitFor(() => fs.existsSync(argsFile) && fs.readFileSync(argsFile, 'utf-8')),
    ).toBeTruthy();
    expect(fs.readFileSync(argsFile, 'utf-8').trim()).toBe(`monograph build --path ${project}`);
  });

  it('records a native-module failure with the allow-scripts fix', () => {
    const globalRoot = path.join(tmp, 'global');
    fakeMonograph(path.join(globalRoot, '@monoes', 'monograph'), {
      body: `throw new Error('Could not locate the bindings file. Tried: better_sqlite3.node');`,
    });
    const mod = loadMod();
    const resolved = mod.resolveMonographEntry(project, { ...NOWHERE, globalRoot });
    children.push(mod.startRebuild(project, { resolved }).pid);
    expect(waitFor(() => mod.readRebuildStatus(project)?.ok === false)).toBe(true);
    const status = mod.readRebuildStatus(project);
    expect(status.reason).toBe('native');
    expect(status.fix).toBe('npm i -g --allow-scripts=better-sqlite3 @monoes/monograph');
  });

  it('writes one build.log line for a repeated unresolvable failure', () => {
    const mod = loadMod();
    const saved = process.env.PATH;
    process.env.PATH = '';
    try {
      for (let i = 0; i < 5; i++)
        expect(mod.startRebuild(project, { resolved: null }).mode).toBe('none');
    } finally {
      process.env.PATH = saved;
    }
    const log = fs.readFileSync(path.join(project, '.monomind', 'graph', 'build.log'), 'utf-8');
    expect(log.trim().split('\n')).toHaveLength(1);
    expect(log).toContain('npm i -g --allow-scripts=better-sqlite3 @monoes/monograph');
    const status = mod.readRebuildStatus(project);
    expect(status).toMatchObject({ ok: false, reason: 'unresolvable', repeats: 5 });
  });
});

describe('capBuildLog', () => {
  it('moves a build.log over 1 MB aside', () => {
    const mod = loadMod();
    const log = path.join(project, '.monomind', 'graph', 'build.log');
    fs.mkdirSync(path.dirname(log), { recursive: true });
    fs.writeFileSync(log, 'x'.repeat(mod.BUILD_LOG_MAX_BYTES + 1));
    mod.capBuildLog(project);
    expect(fs.existsSync(log)).toBe(false);
    expect(fs.statSync(`${log}.1`).size).toBe(mod.BUILD_LOG_MAX_BYTES + 1);
  });
});

describe('claimRebuildLock', () => {
  function lockWith(pid, ageMs) {
    const lock = path.join(project, '.rebuild-lock');
    fs.writeFileSync(lock, String(pid));
    const t = new Date(Date.now() - ageMs);
    fs.utimesSync(lock, t, t);
    return lock;
  }
  // A PID that is certainly not running: a child that already exited.
  const deadPid = () => {
    const { pid } = require('node:child_process').spawnSync(process.execPath, ['-e', '0']);
    return pid;
  };

  it('treats a lock whose PID has exited as stale once past the cooldown', () => {
    const lock = lockWith(deadPid(), 60 * 1000);
    expect(loadMod().claimRebuildLock(lock, 5000, 10 * 60 * 1000)).toBe(true);
    expect(fs.readFileSync(lock, 'utf-8')).toBe(String(process.pid));
  });

  it('keeps a lock whose PID is still running', () => {
    const lock = lockWith(process.pid, 60 * 1000);
    expect(loadMod().claimRebuildLock(lock, 5000, 10 * 60 * 1000)).toBe(false);
  });

  it('keeps a dead-PID lock inside the cooldown', () => {
    const lock = lockWith(deadPid(), 1000);
    expect(loadMod().claimRebuildLock(lock, 5000, 10 * 60 * 1000)).toBe(false);
  });
});

describe('diagnose + sessionWarning', () => {
  it('warns once at SessionStart when the graph is stale and nothing can rebuild it', () => {
    staleGraphRepo(project, 3);
    const mod = loadMod();
    const diag = mod.diagnose(project, NOWHERE);
    expect(diag).toMatchObject({ canRebuild: false, behind: 3, dbExists: true });
    expect(mod.sessionWarning(diag)).toBe(
      '[MONOGRAPH_WARN] The monograph graph is 3 commit(s) behind HEAD and the hooks cannot rebuild it: ' +
        '@monoes/monograph not found by the hooks (project, global npm root, npx cache) — run: ' +
        'npm i -g --allow-scripts=better-sqlite3 @monoes/monograph',
    );
  });

  it('says nothing when the graph is at HEAD', () => {
    staleGraphRepo(project, 0);
    const mod = loadMod();
    expect(mod.sessionWarning(mod.diagnose(project, NOWHERE))).toBeNull();
  });

  it('can rebuild through the monomind CLI on PATH', () => {
    const binDir = path.join(tmp, 'bin');
    fs.mkdirSync(binDir);
    fs.writeFileSync(path.join(binDir, 'monomind'), '#!/bin/sh\n');
    staleGraphRepo(project, 2);
    const mod = loadMod();
    const diag = mod.diagnose(project, { ...NOWHERE, pathEnv: binDir });
    expect(diag.canRebuild).toBe(true);
    expect(mod.sessionWarning(diag)).toBeNull();
  });
});

describe('graphOffNoticeOnce', () => {
  it('says once that the gate and hints are off when the hooks cannot open the graph', () => {
    staleGraphRepo(project, 0);
    const mod = loadMod();
    expect(mod.graphOffNoticeOnce(project, null)).toMatch(
      /^\[MONOGRAPH_OFF\] The hooks cannot load/,
    );
    expect(mod.graphOffNoticeOnce(project, null)).toBeNull();
  });

  it('says once that the graph is past the 50-commit limit', () => {
    staleGraphRepo(project, 51);
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(path.join(project, '.monomind', 'monograph.db'));
    try {
      const mod = loadMod();
      expect(mod.graphOffNoticeOnce(project, db)).toMatch(/is 51 commits behind HEAD \(limit 50\)/);
      expect(mod.graphOffNoticeOnce(project, db)).toBeNull();
    } finally {
      db.close();
    }
  });
});

describe('Node N-API >= 10 guard (#959)', () => {
  it('accepts N-API 10 Node versions (22.14+, 22.20.0, 22.22.0, 23.6+, 24+, 25+) and rejects N-API < 10 (20.19.0, 22.12.0, 22.13.1, 23.5.0)', () => {
    const mod = loadMod();
    expect(mod.meetsNodeFloor('v22.14.0')).toBe(true);
    expect(mod.meetsNodeFloor('v22.20.0')).toBe(true);
    expect(mod.meetsNodeFloor('v22.22.0')).toBe(true);
    expect(mod.meetsNodeFloor('v23.6.0')).toBe(true);
    expect(mod.meetsNodeFloor('v24.21.0')).toBe(true);
    expect(mod.meetsNodeFloor('v25.9.0')).toBe(true);
    expect(mod.meetsNodeFloor('v22.13.1')).toBe(false);
    expect(mod.meetsNodeFloor('v22.12.0')).toBe(false);
    expect(mod.meetsNodeFloor('v23.5.0')).toBe(false);
    expect(mod.meetsNodeFloor('v20.19.0')).toBe(false);
    expect(mod.meetsNodeFloor('v22.20.0', '10')).toBe(true);
    expect(mod.meetsNodeFloor('v23.5.0', '9')).toBe(false);
  });

  it('refuses to dlopen better-sqlite3 and reports Node >=22.22.0 in checkNative, startRebuild, diagnose, and graphOffNoticeOnce', () => {
    staleGraphRepo(project, 3);
    const mod = loadMod();
    const fakePkg = path.join(project, 'node_modules', '@monoes', 'monograph');
    const entry = fakeMonograph(fakePkg);
    const resolved = { entry, pkgDir: fakePkg, version: '4.0.0', source: 'local' };

    for (const ver of ['v22.12.0', 'v23.5.0']) {
      const native = mod.checkNative(resolved, project, ver);
      expect(native.ok).toBe(false);
      expect(native.reason).toBe('node-version');
      expect(native.error).toContain('22.22.0');
      expect(native.error).toContain(ver);
      expect(native.fix).toContain('22.22');

      const started = mod.startRebuild(project, { resolved, nodeVersion: ver });
      expect(started.mode).toBe('none');
      expect(mod.readRebuildStatus(project)).toMatchObject({ ok: false, reason: 'node-version' });

      const diag = mod.diagnose(project, { ...NOWHERE, nodeVersion: ver });
      expect(diag.canRebuild).toBe(false);
      expect(diag.problem).toContain('22.22.0');
      expect(diag.problem).toContain(ver);
      expect(mod.sessionWarning(diag)).toContain('22.22.0');
    }

    const notice = mod.graphOffNoticeOnce(project, null, 'v22.12.0');
    expect(notice).toContain('22.22.0');
    expect(notice).toContain('v22.12.0');
  });

  it('monograph-freshen.cjs exits cleanly with a Node version warning under N-API < 10 (v22.12.0, v23.5.0)', () => {
    staleGraphRepo(project, 2);
    const freshenPath = path.resolve(__dirname, '../../.claude/helpers/monograph-freshen.cjs');
    for (const ver of ['22.12.0', '23.5.0']) {
      const shimPath = path.join(tmp, `ver-${ver}.cjs`);
      fs.writeFileSync(
        shimPath,
        `Object.defineProperty(process, 'version', { value: 'v${ver}', configurable: true });\n` +
          `Object.defineProperty(process.versions, 'node', { value: '${ver}', configurable: true });\n` +
          `Object.defineProperty(process.versions, 'napi', { value: '9', configurable: true });\n`,
      );
      const res = require('node:child_process').spawnSync(
        process.execPath,
        ['-r', shimPath, freshenPath],
        {
          cwd: project,
          env: { ...process.env, CLAUDE_PROJECT_DIR: project },
          encoding: 'utf-8',
        },
      );
      expect(res.signal).toBeNull();
      expect(res.status).toBe(0);
      expect(res.stdout).toContain('[MONOGRAPH_WARN]');
      expect(res.stdout).toContain('22.22.0');
      expect(res.stdout).toContain(`v${ver}`);
    }
  });
});
