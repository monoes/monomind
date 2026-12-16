/**
 * Tests for .claude/helpers/handlers/edit-handler.cjs
 * Builds a minimal mock hCtx and calls handler.handle(hCtx) directly.
 * Verifies: session.metric, the model context it adds,
 * removed messages, and that no unconditional [OK] footer is printed.
 */

import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const EH_PATH = path.resolve(__dirname, '../../.claude/helpers/handlers/edit-handler.cjs');

function loadEH() {
  delete require.cache[EH_PATH];
  return require(EH_PATH);
}

let tmpDir;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eh-test-'));
  fs.mkdirSync(path.join(tmpDir, '.monomind', 'graph'), { recursive: true });
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  vi.restoreAllMocks();
});

function makeHCtx(overrides = {}) {
  return {
    hookInput: {},
    toolInput: {},
    args: [],
    CWD: tmpDir,
    session: null,
    intelligence: null,
    _recordRecentEdit: () => {},
    _findAffectedTests: () => [],
    _maybeRebuildMonograph: () => {},
    _requireMonograph: () => null,
    addContext: () => {},
    ...overrides,
  };
}

// ── session.metric ─────────────────────────────────────────────────────────────

describe('edit-handler session.metric', () => {
  it('calls session.metric("edits") when session is present', async () => {
    const eh = loadEH();
    const mockMetric = vi.fn();
    const hCtx = makeHCtx({ session: { metric: mockMetric } });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await eh.handle(hCtx);
    expect(mockMetric).toHaveBeenCalledWith('edits');
  });

  it('does not throw when session is null', async () => {
    const eh = loadEH();
    const hCtx = makeHCtx({ session: null });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await expect(eh.handle(hCtx)).resolves.not.toThrow();
  });

  it('does not throw when session.metric throws', async () => {
    const eh = loadEH();
    const hCtx = makeHCtx({
      session: {
        metric: () => {
          throw new Error('no active session');
        },
      },
    });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await expect(eh.handle(hCtx)).resolves.not.toThrow();
  });
});

// ── no unconditional [OK] footer ─────────────────────────────────────────────

describe('edit-handler completion message', () => {
  it('does not print [OK] Edit recorded (token-efficiency: dropped per-edit noise)', async () => {
    const eh = loadEH();
    const hCtx = makeHCtx({});
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    await eh.handle(hCtx);
    const output = logSpy.mock.calls.map((c) => c[0]).join('\n');
    expect(output).not.toContain('[OK] Edit recorded');
  });
});

// ── text for the model ─────────────────────────────────────────────────────────

/** Run the handler and return what it added to the model's context. */
async function added(overrides) {
  const lines = [];
  await loadEH().handle(makeHCtx({ addContext: (line) => lines.push(line), ...overrides }));
  return lines.join('\n');
}

describe('edit-handler removed messages', () => {
  it.each([
    '/src/auth/jwt-validator.ts',
    '/tests/auth.test.ts',
    '/project/package.json',
    '/project/tsconfig.json',
  ])('says nothing about %s', async (file_path) => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await added({ hookInput: { file_path } })).toBe('');
    expect(logSpy).not.toHaveBeenCalled();
  });
});

describe('edit-handler affected tests', () => {
  const tests = () => ['/tests/auth.test.ts', '/tests/session.test.ts'];

  it('adds [AFFECTED_TESTS] when _findAffectedTests returns results', async () => {
    const out = await added({ hookInput: { file_path: '/src/a.ts' }, _findAffectedTests: tests });
    expect(out).toContain('[AFFECTED_TESTS] 2 test(s) cover a.ts');
    expect(out).toContain('/tests/session.test.ts');
  });

  it('says it once per file per session, and per subagent', async () => {
    const edit = (hookInput) => added({ hookInput, _findAffectedTests: tests });
    const hookInput = { file_path: '/src/a.ts', session_id: 's1' };
    expect(await edit(hookInput)).toContain('[AFFECTED_TESTS]');
    expect(await edit(hookInput)).toBe('');
    expect(await edit({ ...hookInput, file_path: '/src/b.ts' })).toContain('[AFFECTED_TESTS]');
    expect(await edit({ ...hookInput, session_id: 's2' })).toContain('[AFFECTED_TESTS]');
    expect(await edit({ ...hookInput, agent_id: 'sub-1' })).toContain('[AFFECTED_TESTS]');
  });

  it('adds nothing for test files themselves', async () => {
    const out = await added({
      hookInput: { file_path: '/tests/auth.test.ts' },
      _findAffectedTests: tests,
    });
    expect(out).toBe('');
  });
});

// ── monograph rebuild (#328) ───────────────────────────────────────────────────

describe('edit-handler monograph rebuild', () => {
  const RESOLVE_PATH = path.resolve(__dirname, '../../.claude/helpers/utils/monograph-resolve.cjs');
  let savedEnv;

  beforeEach(() => {
    savedEnv = { PATH: process.env.PATH, npm_config_cache: process.env.npm_config_cache };
    process.env.npm_config_cache = path.join(tmpDir, 'no-npm-cache');
    delete require.cache[RESOLVE_PATH];
  });
  afterEach(async () => {
    // The detached rebuild writes rebuild-status.json and removes the lock
    // after buildAsync returns; wait for it to exit so removing tmpDir can't
    // race those writes (ENOTEMPTY).
    await waitForRebuildExit(path.join(tmpDir, '.monomind', 'graph', '.rebuild-lock'));
    process.env.PATH = savedEnv.PATH;
    if (savedEnv.npm_config_cache === undefined) delete process.env.npm_config_cache;
    else process.env.npm_config_cache = savedEnv.npm_config_cache;
    delete require.cache[RESOLVE_PATH];
  });

  // The rebuild child's PID is in the lock until it removes the lock, its
  // last act. Polls asynchronously so this process can reap its child.
  async function waitForRebuildExit(lock, ms = 10000) {
    let pid;
    try {
      pid = parseInt(fs.readFileSync(lock, 'utf-8'), 10);
    } catch {
      return;
    }
    if (!(pid > 0) || pid === process.pid) return;
    const end = Date.now() + ms;
    while (Date.now() < end) {
      try {
        process.kill(pid, 0);
      } catch {
        return;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
  }

  function waitFor(pred, ms = 8000) {
    const end = Date.now() + ms;
    while (Date.now() < end && !pred()) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
    return pred();
  }

  // Serve `npm root -g` from a fake global root holding a fake @monoes/monograph
  // whose buildAsync writes `marker`.
  function fakeGlobalMonograph(marker) {
    const globalRoot = path.join(tmpDir, 'global');
    const pkgDir = path.join(globalRoot, '@monoes', 'monograph');
    fs.mkdirSync(path.join(pkgDir, 'dist', 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(pkgDir, 'package.json'),
      JSON.stringify({
        name: '@monoes/monograph',
        version: '9.9.9',
        type: 'module',
        exports: { '.': { import: './dist/src/index.js' } },
      }),
    );
    fs.writeFileSync(
      path.join(pkgDir, 'dist', 'src', 'index.js'),
      `import { writeFileSync } from 'node:fs';\nexport async function buildAsync(dir) { writeFileSync(${JSON.stringify(marker)}, dir); }\n`,
    );
    const shimDir = path.join(tmpDir, 'shim');
    fs.mkdirSync(shimDir, { recursive: true });
    fs.writeFileSync(path.join(shimDir, 'npm'), `#!/bin/sh\necho ${JSON.stringify(globalRoot)}\n`);
    fs.chmodSync(path.join(shimDir, 'npm'), 0o755);
    process.env.PATH = shimDir;
  }

  it('rebuilds with a globally installed @monoes/monograph (no bare-specifier import)', async () => {
    const marker = path.join(tmpDir, 'built');
    fakeGlobalMonograph(marker);
    await loadEH().handle(makeHCtx({ hookInput: { file_path: path.join(tmpDir, 'a.ts') } }));
    expect(waitFor(() => fs.existsSync(marker))).toBe(true);
    const log = path.join(tmpDir, '.monomind', 'graph', 'build.log');
    expect(fs.existsSync(log) ? fs.readFileSync(log, 'utf-8') : '').not.toContain(
      'ERR_MODULE_NOT_FOUND',
    );
  });

  it('removes .rebuild-lock once the rebuild finishes', async () => {
    const marker = path.join(tmpDir, 'built');
    fakeGlobalMonograph(marker);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await loadEH().handle(makeHCtx({ hookInput: { file_path: path.join(tmpDir, 'a.ts') } }));
    const lock = path.join(tmpDir, '.monomind', 'graph', '.rebuild-lock');
    expect(waitFor(() => fs.existsSync(marker) && !fs.existsSync(lock))).toBe(true);
  });

  it('records one deduped build.log line when nothing can rebuild', async () => {
    process.env.PATH = '';
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const lock = path.join(tmpDir, '.monomind', 'graph', '.rebuild-lock');
    for (let i = 0; i < 3; i++) {
      await loadEH().handle(makeHCtx({ hookInput: { file_path: path.join(tmpDir, 'a.ts') } }));
      fs.rmSync(lock, { force: true }); // skip the 5 s cooldown
    }
    const log = fs.readFileSync(path.join(tmpDir, '.monomind', 'graph', 'build.log'), 'utf-8');
    expect(log.trim().split('\n')).toHaveLength(1);
    expect(log).toContain('npm i -g --allow-scripts=better-sqlite3 @monoes/monograph');
  });
});
