/**
 * Tests for .claude/helpers/handlers/session-restore-handler.cjs
 * Covers: neural kill switch, daemon detection, registry surfacing,
 *         update notification, knowledge preload, stale helper warning.
 */

import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

const _savedHookQuiet = process.env.MONOMIND_HOOK_QUIET;

// ── Minimal hCtx factory ─────────────────────────────────────────────────────

function makeHCtx(overrides = {}) {
  const cwd = overrides.CWD || os.tmpdir();
  return {
    hookInput: {},
    session: null,
    intelligence: null,
    CWD: cwd,
    helpersDir: overrides.helpersDir || cwd, // non-existent subdir so dynamic imports fail safely
    runWithTimeout: async (fn) => {
      try {
        return await fn();
      } catch {
        return null;
      }
    },
    _openMonographDb: () => null,
    _autoIndexKnowledge: () => 0,
    _buildKnowledgeSearchFn: () => async () => [],
    getMonographSuggestions: () => [],
    get _hooksModule() {
      return null;
    },
    set _hooksModule(_) {},
    ...overrides,
  };
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function loadHandler() {
  const handlerPath = path.resolve(
    __dirname,
    '../../.claude/helpers/handlers/session-restore-handler.cjs',
  );
  delete require.cache[handlerPath];
  return require(handlerPath);
}

// Capture console.log output during a handler run
async function runCapture(hCtx) {
  const lines = [];
  const origLog = console.log;
  const origWarn = console.warn;
  console.log = (...a) => lines.push(a.join(' '));
  console.warn = (...a) => lines.push(a.join(' '));
  try {
    const handler = loadHandler();
    await handler.handleRestore(hCtx);
  } finally {
    console.log = origLog;
    console.warn = origWarn;
  }
  return lines;
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('session-restore-handler', () => {
  let tmpDir;

  beforeEach(() => {
    delete process.env.MONOMIND_HOOK_QUIET;
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-test-'));
    fs.mkdirSync(path.join(tmpDir, '.monomind'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, '.claude'), { recursive: true });
  });

  afterEach(() => {
    if (_savedHookQuiet !== undefined) process.env.MONOMIND_HOOK_QUIET = _savedHookQuiet;
    else delete process.env.MONOMIND_HOOK_QUIET;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('completes without error when all subsystems are absent', async () => {
    const hCtx = makeHCtx({ CWD: tmpDir });
    await expect(runCapture(hCtx)).resolves.toBeInstanceOf(Array);
  });

  it('logs session restored when no session module is provided', async () => {
    const hCtx = makeHCtx({ CWD: tmpDir, session: null });
    const lines = await runCapture(hCtx);
    const sessionLine = lines.find((l) => l.includes('Session restored') || l.includes('[OK]'));
    expect(sessionLine).toBeTruthy();
  });

  it('calls session.restore() when session module is present', async () => {
    let restoreCalled = false;
    const hCtx = makeHCtx({
      CWD: tmpDir,
      session: {
        restore: () => {
          restoreCalled = true;
          return true;
        },
      },
    });
    await runCapture(hCtx);
    expect(restoreCalled).toBe(true);
  });

  it('does not log [REGISTRY] noise even when registry.json has agents', async () => {
    const regPath = path.join(tmpDir, '.monomind', 'registry.json');
    fs.writeFileSync(regPath, JSON.stringify({ agents: ['a', 'b', 'c'] }));
    const hCtx = makeHCtx({ CWD: tmpDir });
    const lines = await runCapture(hCtx);
    expect(lines.find((l) => l.includes('[REGISTRY]'))).toBeUndefined();
  });

  it('skips [SHARED_INSTRUCTIONS] when CLAUDE.md already contains the same text, but keeps it when different or on compact', async () => {
    fs.mkdirSync(path.join(tmpDir, '.agents'), { recursive: true });
    const sharedText = '## Shared Rules\nAlways run pnpm test before committing.\n';
    fs.writeFileSync(path.join(tmpDir, '.agents', 'shared_instructions.md'), sharedText);

    // 1. Different CLAUDE.md -> shared instructions ARE injected
    fs.writeFileSync(path.join(tmpDir, 'CLAUDE.md'), '# Project\nUnrelated rules.\n');
    const diffLines = await runCapture(makeHCtx({ CWD: tmpDir }));
    expect(diffLines.join('\n')).toContain('Always run pnpm test before committing.');

    // 2. CLAUDE.md contains the same text -> skipped at startup
    fs.writeFileSync(path.join(tmpDir, 'CLAUDE.md'), `# Project\n\n${sharedText}`);
    const sameLines = await runCapture(makeHCtx({ CWD: tmpDir, hookInput: { source: 'startup' } }));
    expect(sameLines.join('\n')).not.toContain('[SHARED_INSTRUCTIONS]');
    expect(sameLines.join('\n')).not.toContain('Always run pnpm test before committing.');

    // 3. On source: compact -> always restored even when CLAUDE.md matches
    const compactLines = await runCapture(
      makeHCtx({ CWD: tmpDir, hookInput: { source: 'compact' } }),
    );
    expect(compactLines.join('\n')).toContain('Always run pnpm test before committing.');
  });

  it('drops [INFO] hooks-workers banner from session-restore stdout', async () => {
    const hCtx = makeHCtx({ CWD: tmpDir, _ensureHooksModule: async () => ({}) });
    const lines = await runCapture(hCtx);
    expect(lines.find((l) => l.includes('[INFO] @monoes/hooks'))).toBeUndefined();
  });

  it('surfaces [AGENT_RUNTIMES] with installed, exec-supported runtimes from the scan cache', async () => {
    fs.writeFileSync(
      path.join(tmpDir, '.monomind', 'agent-runtimes.json'),
      JSON.stringify({
        v: 1,
        agents: [
          { id: 'codex', installed: true, execution_supported: true },
          { id: 'antigravity', installed: true, execution_supported: true, binary: '/x/bin/agy' },
          { id: 'freebuff', installed: false, execution_supported: false },
          { id: 'grok', installed: true, execution_supported: false },
        ],
      }),
    );
    const lines = await runCapture(makeHCtx({ CWD: tmpDir }));
    const rtLine = lines.find((l) => l.includes('[AGENT_RUNTIMES]'));
    expect(rtLine).toContain('codex, antigravity (agy)');
    expect(rtLine).not.toContain('freebuff');
    expect(rtLine).not.toContain('grok');
  });

  it('surfaces [AGENT_RUNTIMES] in quiet mode, which the instructions rely on (0.5)', async () => {
    fs.writeFileSync(
      path.join(tmpDir, '.monomind', 'agent-runtimes.json'),
      JSON.stringify({
        v: 1,
        agents: [{ id: 'codex', installed: true, execution_supported: true }],
      }),
    );
    process.env.MONOMIND_HOOK_QUIET = '1';
    const lines = await runCapture(makeHCtx({ CWD: tmpDir }));
    expect(lines.find((l) => l.includes('[AGENT_RUNTIMES]'))).toContain('codex');
  });

  it('on source "compact", re-sends shared instructions and allows excerpts again (0.4)', async () => {
    const seen = require('../../.claude/helpers/utils/session-seen.cjs');
    fs.mkdirSync(path.join(tmpDir, '.agents'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, '.agents', 'shared_instructions.md'), 'shared rules');
    process.env.MONOMIND_HOOK_QUIET = '1';
    const left = () =>
      ['second-brain', 'edit-context'].map((n) => seen.unseen(tmpDir, n, 's1', ['k']).length);
    seen.remember(tmpDir, 'second-brain', 's1', ['k']);
    seen.remember(tmpDir, 'edit-context', 's1', ['k']);

    await runCapture(makeHCtx({ CWD: tmpDir, hookInput: { session_id: 's1', source: 'resume' } }));
    expect(left()).toEqual([0, 0]);

    const hookInput = { session_id: 's1', source: 'compact' };
    const lines = await runCapture(makeHCtx({ CWD: tmpDir, hookInput }));
    expect(left()).toEqual([1, 1]);
    expect(lines).toContain('shared rules');
  });

  it('still surfaces [AGENT_RUNTIMES] from an expired cache when a rescan is unavailable (#676)', async () => {
    const rtFile = path.join(tmpDir, '.monomind', 'agent-runtimes.json');
    fs.writeFileSync(
      rtFile,
      JSON.stringify({
        v: 1,
        agents: [{ id: 'codex', installed: true, execution_supported: true }],
      }),
    );
    const old = new Date(Date.now() - 3 * 86400000);
    fs.utimesSync(rtFile, old, old);
    const savedPath = process.env.PATH;
    process.env.PATH = path.join(tmpDir, 'no-bin');
    let lines;
    try {
      lines = await runCapture(makeHCtx({ CWD: tmpDir }));
    } finally {
      process.env.PATH = savedPath;
    }
    expect(lines.find((l) => l.includes('[AGENT_RUNTIMES]'))).toContain('codex');
  });

  describe('agent runtime scan never blocks session start', () => {
    const rtFile = () => path.join(tmpDir, '.monomind', 'agent-runtimes.json');

    // A `monomind` the binary lookup finds first (node_modules/.bin), run by
    // node so it needs nothing on PATH. PATH points nowhere during the run, so
    // nothing else (npm, npx) is reachable either.
    function stubMonomind(body) {
      const binDir = path.join(tmpDir, 'node_modules', '.bin');
      fs.mkdirSync(binDir, { recursive: true });
      fs.writeFileSync(path.join(binDir, 'monomind'), `#!${process.execPath}\n${body}\n`, {
        mode: 0o755,
      });
      // The 6-hourly helper self-heal would otherwise spawn npx here.
      fs.writeFileSync(
        path.join(tmpDir, '.monomind', 'helpers-heal-check.json'),
        JSON.stringify({ ts: Date.now() }),
      );
    }

    async function timedRun() {
      const savedPath = process.env.PATH;
      process.env.PATH = path.join(tmpDir, 'no-bin');
      const t0 = Date.now();
      try {
        const lines = await runCapture(makeHCtx({ CWD: tmpDir }));
        return { lines, ms: Date.now() - t0 };
      } finally {
        process.env.PATH = savedPath;
      }
    }

    async function waitFor(check, ms = 5000) {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        if (check()) return true;
        await new Promise((r) => setTimeout(r, 50));
      }
      return check();
    }

    it('returns fast with a 10 s scan and still prints a stale cache', async () => {
      stubMonomind('setTimeout(() => {}, 10000);');
      fs.writeFileSync(
        rtFile(),
        JSON.stringify({ agents: [{ id: 'codex', installed: true, execution_supported: true }] }),
      );
      const old = new Date(Date.now() - 3 * 86400000);
      fs.utimesSync(rtFile(), old, old);
      const { lines, ms } = await timedRun();
      expect(ms).toBeLessThan(1000);
      expect(lines.find((l) => l.includes('[AGENT_RUNTIMES]'))).toContain('codex');
    }, 15000);

    it('returns fast with no cache and prints no runtimes line', async () => {
      stubMonomind('setTimeout(() => {}, 10000);');
      const { lines, ms } = await timedRun();
      expect(ms).toBeLessThan(1000);
      expect(lines.find((l) => l.includes('[AGENT_RUNTIMES]'))).toBeUndefined();
    }, 15000);

    it('the background scan writes the cache for the next session', async () => {
      stubMonomind(
        `process.stdout.write(JSON.stringify({ agents: [{ id: 'grok', installed: true, execution_supported: true }] }));`,
      );
      await timedRun();
      expect(await waitFor(() => fs.existsSync(rtFile()))).toBe(true);
      expect(JSON.parse(fs.readFileSync(rtFile(), 'utf-8')).agents[0].id).toBe('grok');
      const { lines } = await timedRun();
      expect(lines.find((l) => l.includes('[AGENT_RUNTIMES]'))).toContain('grok');
    }, 15000);

    it('retries a failing scan at most once an hour', async () => {
      const counter = path.join(tmpDir, 'scans-h1');
      stubMonomind(
        `require('fs').appendFileSync(${JSON.stringify(counter)}, 'x'); process.exit(1);`,
      );
      await timedRun();
      expect(await waitFor(() => fs.existsSync(counter))).toBe(true);
      await timedRun();
      await new Promise((r) => setTimeout(r, 1000));
      expect(fs.readFileSync(counter, 'utf-8')).toBe('x');
      expect(fs.existsSync(rtFile())).toBe(false);
    }, 15000);
  });

  it('surfaces [UPDATE_AVAILABLE] when pending-update.json has from≠to', async () => {
    const updatePath = path.join(tmpDir, '.monomind', 'pending-update.json');
    fs.writeFileSync(updatePath, JSON.stringify({ from: '1.10.28', to: '1.10.29' }));
    const hCtx = makeHCtx({ CWD: tmpDir });
    const lines = await runCapture(hCtx);
    const updateLine = lines.find((l) => l.includes('[UPDATE_AVAILABLE]'));
    expect(updateLine).toBeTruthy();
    expect(updateLine).toContain('1.10.28');
  });

  it('does not log [UPDATE_AVAILABLE] when from===to', async () => {
    const updatePath = path.join(tmpDir, '.monomind', 'pending-update.json');
    fs.writeFileSync(updatePath, JSON.stringify({ from: '1.10.29', to: '1.10.29' }));
    const hCtx = makeHCtx({ CWD: tmpDir });
    const lines = await runCapture(hCtx);
    expect(lines.find((l) => l.includes('[UPDATE_AVAILABLE]'))).toBeUndefined();
  });

  it('logs [KNOWLEDGE_INDEXED] when _autoIndexKnowledge returns > 0', async () => {
    const hCtx = makeHCtx({ CWD: tmpDir, _autoIndexKnowledge: () => 7 });
    const lines = await runCapture(hCtx);
    const kLine = lines.find((l) => l.includes('[KNOWLEDGE_INDEXED]'));
    expect(kLine).toBeTruthy();
    expect(kLine).toContain('7');
  });

  it('does not log [KNOWLEDGE_INDEXED] when autoIndex returns 0', async () => {
    const hCtx = makeHCtx({ CWD: tmpDir, _autoIndexKnowledge: () => 0 });
    const lines = await runCapture(hCtx);
    expect(lines.find((l) => l.includes('[KNOWLEDGE_INDEXED]'))).toBeUndefined();
  });

  it('does not invoke the unused KnowledgeRetriever preload search on session-restore', async () => {
    let called = 0;
    const hCtx = makeHCtx({
      CWD: tmpDir,
      _buildKnowledgeSearchFn: () => async () => {
        called++;
        return [{ key: 'c1', value: 'some text', score: 0.8, metadata: {} }];
      },
    });
    const lines = await runCapture(hCtx);
    expect(lines.find((l) => l.includes('[KNOWLEDGE_PRELOADED]'))).toBeUndefined();
    expect(called).toBe(0);
  });

  it('handles session module that throws without crashing handler', async () => {
    const hCtx = makeHCtx({
      CWD: tmpDir,
      session: {
        restore: () => {
          throw new Error('db locked');
        },
      },
    });
    await expect(runCapture(hCtx)).resolves.toBeInstanceOf(Array);
  });

  it('writes last-update-check.json on first run', async () => {
    const hCtx = makeHCtx({ CWD: tmpDir });
    await runCapture(hCtx);
    const checkPath = path.join(tmpDir, '.monomind', 'last-update-check.json');
    expect(fs.existsSync(checkPath)).toBe(true);
    const data = JSON.parse(fs.readFileSync(checkPath, 'utf-8'));
    expect(data.timestamp).toBeTruthy();
  });

  it('skips update check when last-update-check.json is < 24h old', async () => {
    const checkPath = path.join(tmpDir, '.monomind', 'last-update-check.json');
    fs.writeFileSync(checkPath, JSON.stringify({ timestamp: new Date().toISOString() }));
    const mtime = fs.statSync(checkPath).mtimeMs;
    const hCtx = makeHCtx({ CWD: tmpDir });
    await runCapture(hCtx);
    // File should not have been rewritten (mtime unchanged)
    expect(fs.statSync(checkPath).mtimeMs).toBe(mtime);
  });

  // The dev repo is known by tracked files: the CLI's package.json (by its
  // real name) and scripts/sync-claude-trees.mjs. packages/@monomind/cli/.claude
  // is generated and gitignored, so a fresh clone or a new worktree lacks it.
  function makeDevRepoMarkers(root) {
    fs.mkdirSync(path.join(root, 'packages', '@monomind', 'cli'), { recursive: true });
    fs.writeFileSync(
      path.join(root, 'packages', '@monomind', 'cli', 'package.json'),
      JSON.stringify({ name: '@monoes/monomindcli', version: '1.0.0' }),
    );
    fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(root, 'scripts', 'sync-claude-trees.mjs'), '');
  }

  async function runWithoutPath(hCtx) {
    // Nothing on PATH: even a regression cannot reach the real npx.
    const savedPath = process.env.PATH;
    process.env.PATH = path.join(tmpDir, 'no-bin');
    try {
      return await runCapture(hCtx);
    } finally {
      process.env.PATH = savedPath;
    }
  }

  it('suppresses [STALE_HELPERS] when running inside the monomind dev repo', async () => {
    makeDevRepoMarkers(tmpDir);
    const hCtx = makeHCtx({ CWD: tmpDir });
    const lines = await runWithoutPath(hCtx);
    expect(lines.find((l) => l.includes('[STALE_HELPERS]'))).toBeUndefined();
  });

  it('never heals source helpers or spawns doctor --fix in a dev repo without the generated tree', async () => {
    makeDevRepoMarkers(tmpDir);
    const bundled = path.join(tmpDir, 'bundled-h1');
    fs.mkdirSync(bundled, { recursive: true });
    fs.writeFileSync(path.join(bundled, 'hook-handler.cjs'), '// published copy\n');
    const local = path.join(tmpDir, '.claude', 'helpers', 'hook-handler.cjs');
    fs.mkdirSync(path.dirname(local), { recursive: true });
    fs.writeFileSync(local, '// source of truth\n');
    const lines = await runWithoutPath(makeHCtx({ CWD: tmpDir, helpersDir: bundled }));
    expect(fs.readFileSync(local, 'utf-8')).toBe('// source of truth\n');
    expect(lines.find((l) => l.includes('[STALE_HELPERS]'))).toBeUndefined();
    // The doctor --fix spawn is gated on writing this marker first.
    expect(fs.existsSync(path.join(tmpDir, '.monomind', 'helpers-heal-check.json'))).toBe(false);
  });

  it('does not take a lookalike package.json for the dev repo', async () => {
    makeDevRepoMarkers(tmpDir);
    fs.writeFileSync(
      path.join(tmpDir, 'packages', '@monomind', 'cli', 'package.json'),
      JSON.stringify({ name: 'someone-else' }),
    );
    fs.writeFileSync(
      path.join(tmpDir, '.monomind', 'helpers-heal-check.json'),
      JSON.stringify({ ts: Date.now() }),
    );
    const bundled = path.join(tmpDir, 'bundled-h1');
    fs.mkdirSync(bundled, { recursive: true });
    fs.writeFileSync(path.join(bundled, 'hook-handler.cjs'), '// published copy\n');
    const lines = await runWithoutPath(makeHCtx({ CWD: tmpDir, helpersDir: bundled }));
    expect(lines.find((l) => l.includes('[STALE_HELPERS]'))).toContain('hook-handler.cjs');
  });

  it('does not probe [CONTROL_UI] when daemon.pid and monomind.config.json are both absent', async () => {
    const hCtx = makeHCtx({ CWD: tmpDir });
    const lines = await runCapture(hCtx);
    expect(lines.find((l) => l.includes('[CONTROL_UI]'))).toBeUndefined();
  });

  it('completes without error when monomind.config.json exists (probe condition)', async () => {
    fs.writeFileSync(path.join(tmpDir, 'monomind.config.json'), JSON.stringify({ daemon: {} }));
    const hCtx = makeHCtx({ CWD: tmpDir });
    // The http probe is async fire-and-forget; handler must not throw synchronously
    await expect(runCapture(hCtx)).resolves.toBeInstanceOf(Array);
  });

  // The CLI keys the knowledge store to the PROJECT ROOT, so a session started
  // in a package subdirectory finds no doc-metadata.jsonl under CWD. Before the
  // git-root fallback, that silently disabled re-ingestion forever — no error,
  // no log line, the Second Brain just stopped noticing changed documents.
  describe('knowledge reindex root resolution', () => {
    /** Metadata written LAST, so no document looks newer and no ingest spawns. */
    const seedKnowledge = (root) => {
      fs.writeFileSync(path.join(root, 'notes.md'), '# notes\n');
      const kdir = path.join(root, '.monomind', 'knowledge');
      fs.mkdirSync(kdir, { recursive: true });
      fs.writeFileSync(
        path.join(kdir, 'doc-metadata.jsonl'),
        `${JSON.stringify({
          filePath: path.join(root, 'notes.md'),
          contentHash: 'h',
          chunkCount: 1,
          indexedAt: '2026-07-28T00:00:00Z',
          scope: 'shared',
          size: 8,
        })}\n`,
      );
    };

    it('finds the knowledge base from a package subdirectory', async () => {
      const root = tmpDir;
      seedKnowledge(root);
      const sub = path.join(root, 'packages', 'cli');
      fs.mkdirSync(sub, { recursive: true });

      await runCapture(makeHCtx({ CWD: sub }));

      // The rate-limit marker is written at the resolved root before scanning —
      // its presence there (and absence under the subdir) proves the fallback ran.
      expect(fs.existsSync(path.join(root, '.monomind', 'knowledge', 'reindex-check.json'))).toBe(
        true,
      );
      expect(fs.existsSync(path.join(sub, '.monomind', 'knowledge', 'reindex-check.json'))).toBe(
        false,
      );
    });

    it('still prefers CWD when it has its own knowledge base', async () => {
      const root = tmpDir;
      seedKnowledge(root);
      const nested = path.join(root, 'nested');
      fs.mkdirSync(nested, { recursive: true });
      seedKnowledge(nested);

      await runCapture(makeHCtx({ CWD: nested }));

      // Nearest wins: a directory with its own brain is not redirected upward.
      expect(fs.existsSync(path.join(nested, '.monomind', 'knowledge', 'reindex-check.json'))).toBe(
        true,
      );
      expect(fs.existsSync(path.join(root, '.monomind', 'knowledge', 'reindex-check.json'))).toBe(
        false,
      );
    });

    // #901: session start reports indexed files that are gone, and changes
    // nothing.
    describe('indexed documents that are gone', () => {
      const logOf = (root) => path.join(root, '.monomind', 'knowledge', 'doc-metadata.jsonl');
      const append = (root, name, extra = {}) =>
        fs.appendFileSync(
          logOf(root),
          `${JSON.stringify({
            filePath: path.join(root, name),
            contentHash: 'h',
            chunkCount: 1,
            scope: 'shared',
            ...extra,
          })}\n`,
        );
      const stale = async () =>
        (await runCapture(makeHCtx({ CWD: tmpDir }))).find((l) => l.includes('[KNOWLEDGE_STALE]'));

      it('reports them with the command that previews the reconcile', async () => {
        seedKnowledge(tmpDir);
        append(tmpDir, 'gone.md');
        const before = fs.readFileSync(logOf(tmpDir), 'utf-8');

        const line = await stale();

        expect(line).toContain('1 of 2');
        expect(line).toContain('gone.md');
        expect(line).toContain('monomind doc reconcile');
        expect(fs.readFileSync(logOf(tmpDir), 'utf-8')).toBe(before);
      });

      it('says nothing when every indexed file exists or was already removed', async () => {
        seedKnowledge(tmpDir);
        append(tmpDir, 'removed.md');
        append(tmpDir, 'removed.md', { contentHash: '', chunkCount: -1 });

        expect(await stale()).toBeUndefined();
      });
    });

    // #416: the background reindex ran `npx -y monomind@latest doc ingest .`
    // over the whole repo — a different version than installed, and 2,400
    // files incl. package READMEs, duplicates and org run logs.
    describe('reindex command', () => {
      const cmd = (root, pathEnv = '') => loadHandler().knowledgeIngestCommand(root, pathEnv);
      const layout = (root) => {
        fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
        fs.mkdirSync(path.join(root, 'doc'), { recursive: true });
        fs.mkdirSync(path.join(root, 'packages', 'x'), { recursive: true });
        fs.writeFileSync(path.join(root, 'README.md'), '# r\n');
        fs.writeFileSync(path.join(root, 'CHANGELOG.md'), '# c\n');
        fs.writeFileSync(path.join(root, 'notes.txt'), 'n\n');
        fs.writeFileSync(path.join(root, 'packages', 'x', 'README.md'), '# x\n');
      };

      it('uses the project-local binary and scoped paths', () => {
        layout(tmpDir);
        const bin = path.join(tmpDir, 'node_modules', '.bin', 'monomind');
        fs.mkdirSync(path.dirname(bin), { recursive: true });
        fs.writeFileSync(bin, '#!/bin/sh\n');
        const c = cmd(tmpDir);
        expect(c.cmd).toBe(bin);
        expect(c.args).toEqual(['doc', 'ingest', 'docs', 'doc', 'CHANGELOG.md', 'README.md']);
        expect(c.targets).toEqual(['docs', 'doc', 'CHANGELOG.md', 'README.md']);
        expect(JSON.stringify(c)).not.toContain('npx');
        expect(JSON.stringify(c)).not.toContain('@latest');
      });

      it('leaves generated reports out of the background reindex (#896)', () => {
        layout(tmpDir);
        fs.writeFileSync(path.join(tmpDir, 'GRAPH_REPORT.md'), '# generated\n');
        const bin = path.join(tmpDir, 'node_modules', '.bin', 'monomind');
        fs.mkdirSync(path.dirname(bin), { recursive: true });
        fs.writeFileSync(bin, '#!/bin/sh\n');
        expect(cmd(tmpDir).targets).not.toContain('GRAPH_REPORT.md');
      });

      it('falls back to the monorepo CLI entry with node', () => {
        layout(tmpDir);
        const cli = path.join(tmpDir, 'packages', '@monomind', 'cli', 'bin', 'cli.js');
        fs.mkdirSync(path.dirname(cli), { recursive: true });
        fs.writeFileSync(cli, '');
        const c = cmd(tmpDir);
        expect(c.cmd).toBe(process.execPath);
        expect(c.args.slice(0, 3)).toEqual([cli, 'doc', 'ingest']);
      });

      it('returns null with no installed binary (never npx)', () => {
        layout(tmpDir);
        expect(cmd(tmpDir)).toBeNull();
      });

      it('returns null when there is nothing in scope to ingest', () => {
        const bin = path.join(tmpDir, 'node_modules', '.bin', 'monomind');
        fs.mkdirSync(path.dirname(bin), { recursive: true });
        fs.writeFileSync(bin, '#!/bin/sh\n');
        expect(cmd(tmpDir)).toBeNull();
      });
    });

    it('does nothing when no knowledge base exists anywhere', async () => {
      const root = tmpDir;
      const sub = path.join(root, 'packages', 'cli');
      fs.mkdirSync(sub, { recursive: true });

      await runCapture(makeHCtx({ CWD: sub }));

      expect(fs.existsSync(path.join(root, '.monomind', 'knowledge', 'reindex-check.json'))).toBe(
        false,
      );
      expect(fs.existsSync(path.join(sub, '.monomind', 'knowledge', 'reindex-check.json'))).toBe(
        false,
      );
    });
  });
});

// ── Stale helper refresh never replaces the user's helpers (#911) ───────────

describe('session-restore stale helper refresh (#911)', () => {
  const repoHelpers = path.resolve(__dirname, '../../.claude/helpers');
  // utils/system-pressure.cjs as an earlier release shipped it.
  const oldShipped = fs.readFileSync(
    path.resolve(
      __dirname,
      '../../packages/@monomind/cli/src/__tests__/fixtures/helpers/system-pressure.07c27c98b.cjs.txt',
    ),
    'utf-8',
  );
  const MINE = '// my own helper\n';
  const OLDER = '// installed by an older release\n';
  const sha256 = (text) => createHash('sha256').update(text).digest('hex');
  let tmp;

  const local = (rel) => path.join(tmp, '.claude', 'helpers', rel);
  const bundled = (rel) => fs.readFileSync(path.join(repoHelpers, rel), 'utf-8');
  const read = (rel) => fs.readFileSync(local(rel), 'utf-8');
  const put = (rel, text) => {
    fs.mkdirSync(path.dirname(local(rel)), { recursive: true });
    fs.writeFileSync(local(rel), text);
  };
  const manifestPath = () => path.join(tmp, '.monomind', 'init-manifest.json');
  const recordedFiles = () => JSON.parse(fs.readFileSync(manifestPath(), 'utf-8')).files;
  const record = (files) =>
    fs.writeFileSync(
      manifestPath(),
      JSON.stringify({
        version: 1,
        skills: ['kept-field'],
        files: Object.fromEntries(
          Object.entries(files).map(([rel, text]) => [`.claude/helpers/${rel}`, sha256(text)]),
        ),
      }),
    );

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'srh-heal-'));
    fs.mkdirSync(path.join(tmp, '.monomind'), { recursive: true });
    // A fresh marker: the test must not spawn the background `npx` doctor.
    fs.writeFileSync(
      path.join(tmp, '.monomind', 'helpers-heal-check.json'),
      JSON.stringify({ ts: Date.now() }),
    );
    fs.cpSync(repoHelpers, path.join(tmp, 'node_modules', 'monomind', '.claude', 'helpers'), {
      recursive: true,
    });
  });
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

  const restore = () =>
    runCapture(makeHCtx({ CWD: tmp, helpersDir: path.join(tmp, '.claude', 'helpers') }));

  it('keeps helpers the user wrote or edited, with the new version beside them', async () => {
    put('statusline.cjs', MINE);
    put('handlers/gates-handler.cjs', MINE);
    record({ 'handlers/gates-handler.cjs': OLDER });

    const lines = await restore();

    for (const rel of ['statusline.cjs', 'handlers/gates-handler.cjs']) {
      expect(read(rel), rel).toBe(MINE);
      expect(read(`${rel}.monomind-new`), rel).toBe(bundled(rel));
    }
    expect(lines.join('\n')).toMatch(/\[STALE_HELPERS\] Kept .*statusline\.cjs/);
  });

  it('refreshes stale shipped helpers and records what it wrote', async () => {
    put('utils/system-pressure.cjs', oldShipped);
    put('hook-handler.cjs', OLDER);
    record({ 'hook-handler.cjs': OLDER });

    await restore();

    for (const rel of ['utils/system-pressure.cjs', 'hook-handler.cjs', 'statusline.cjs']) {
      expect(read(rel), rel).toBe(bundled(rel));
      expect(fs.existsSync(local(`${rel}.monomind-new`)), rel).toBe(false);
      expect(recordedFiles()[`.claude/helpers/${rel}`], rel).toBe(sha256(bundled(rel)));
    }
    expect(JSON.parse(fs.readFileSync(manifestPath(), 'utf-8')).skills).toEqual(['kept-field']);
  });

  // skip-reason: the fake npx is a shell script, which Windows cannot run
  describe.skipIf(process.platform === 'win32')('background doctor --fix', () => {
    const stamp = (version) =>
      fs.writeFileSync(
        path.join(tmp, '.monomind', 'helpers-version.json'),
        JSON.stringify({ version }),
      );
    const marker = () => path.join(tmp, '.monomind', 'helpers-heal-check.json');

    // A fake npx, alone on PATH, that records its arguments.
    async function healArgs() {
      const bin = path.join(tmp, 'bin');
      const out = path.join(tmp, 'npx-args');
      fs.mkdirSync(bin);
      fs.writeFileSync(path.join(bin, 'npx'), `#!/bin/sh\necho "$*" > '${out}'\n`, {
        mode: 0o755,
      });
      fs.rmSync(marker());
      // No bundled copy: a pure npx project, where nothing else sets the stamp.
      fs.rmSync(path.join(tmp, 'node_modules'), { recursive: true });
      const savedPath = process.env.PATH;
      process.env.PATH = bin;
      try {
        await restore();
      } finally {
        process.env.PATH = savedPath;
      }
      if (!fs.existsSync(marker())) return null; // written before any spawn
      await vi.waitFor(() => expect(fs.readFileSync(out, 'utf-8')).toMatch(/\n$/), 10_000);
      return fs.readFileSync(out, 'utf-8').trim();
    }

    it('runs the version that wrote the helpers, never latest', async () => {
      stamp('2.31.4');
      expect(await healArgs()).toBe('-y monomind@2.31.4 doctor --fix --component helpers');
    });

    it.each([undefined, 'latest', '2.31.4 & calc'])(
      'does not run for a recorded version of %s',
      async (version) => {
        if (version) stamp(version);
        expect(await healArgs()).toBeNull();
      },
    );
  });

  it('leaves an unreadable init manifest untouched', async () => {
    fs.writeFileSync(manifestPath(), '{ broken');

    await restore();

    expect(fs.readFileSync(manifestPath(), 'utf-8')).toBe('{ broken');
  });
});

// ── Skill registry freshness ────────────────────────────────────────────────

describe('session-restore skill registry refresh', () => {
  let tmp;
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'srh-skillreg-'));
    const skill = path.join(tmp, '.claude', 'skills', 'alpha-skill');
    fs.mkdirSync(skill, { recursive: true });
    fs.writeFileSync(
      path.join(skill, 'SKILL.md'),
      '---\nname: alpha-skill\ndescription: Alpha things\n---\n# Alpha\n',
    );
  });
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  it('builds skill-registry.json when it is missing, without a registry.json', async () => {
    process.env.MONOMIND_HOOK_QUIET = '1';
    try {
      await loadHandler().handleRestore(makeHCtx({ CWD: tmp }));
    } finally {
      if (_savedHookQuiet !== undefined) process.env.MONOMIND_HOOK_QUIET = _savedHookQuiet;
      else delete process.env.MONOMIND_HOOK_QUIET;
    }
    const reg = JSON.parse(
      fs.readFileSync(path.join(tmp, '.claude', 'helpers', 'skill-registry.json'), 'utf-8'),
    );
    expect(reg.skills.map((s) => s.skill)).toContain('alpha-skill');
  });
});

// ── Token summary stays off the hot path (#403) ─────────────────────────────

describe('session-restore token summary (#403)', () => {
  let tmp;
  const savedConfigDir = process.env.CLAUDE_CONFIG_DIR;
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'srh-tokens-'));
  });
  afterEach(() => {
    if (savedConfigDir !== undefined) process.env.CLAUDE_CONFIG_DIR = savedConfigDir;
    else delete process.env.CLAUDE_CONFIG_DIR;
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('writes token-summary.json from the cache without reading any transcript', async () => {
    // A large transcript tree: parsing it synchronously is what hung SessionStart.
    const home = path.join(tmp, 'claude-home');
    const now = new Date().toISOString();
    const lines = [
      JSON.stringify({ type: 'user', timestamp: now, message: { role: 'user', content: 'hi' } }),
    ];
    for (let i = 0; i < 2000; i++) {
      lines.push(
        JSON.stringify({
          type: 'assistant',
          timestamp: now,
          message: {
            id: `m${i}`,
            model: 'claude-sonnet-4-5',
            usage: { input_tokens: 100, output_tokens: 50 },
            content: [{ type: 'text', text: 'x' }],
          },
        }),
      );
    }
    for (let f = 0; f < 20; f++) {
      const dir = path.join(home, 'projects', `proj-${f % 4}`);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, `t${f}.jsonl`), `${lines.join('\n')}\n`);
    }
    const totals = { todayCost: 1.23, todayCalls: 7, monthCost: 45.6, monthCalls: 89 };
    fs.writeFileSync(
      path.join(home, '.monomind-token-summary.json'),
      JSON.stringify({ computedAt: Date.now(), totals }),
    );
    process.env.CLAUDE_CONFIG_DIR = home;

    // Only the real token tracker in helpersDir, so nothing else is pulled in.
    const helpersDir = path.join(tmp, 'helpers');
    fs.mkdirSync(helpersDir);
    fs.copyFileSync(
      path.resolve(__dirname, '../../.claude/helpers/token-tracker.cjs'),
      path.join(helpersDir, 'token-tracker.cjs'),
    );
    const cwd = path.join(tmp, 'project');
    fs.mkdirSync(path.join(cwd, '.monomind'), { recursive: true });

    let transcriptReads = 0;
    const cjsFs = require('node:fs');
    const cjsOrig = cjsFs.readFileSync;
    cjsFs.readFileSync = (file, ...rest) => {
      if (String(file).endsWith('.jsonl')) transcriptReads++;
      return cjsOrig.call(cjsFs, file, ...rest);
    };
    const started = Date.now();
    try {
      await runCapture(makeHCtx({ CWD: cwd, helpersDir }));
    } finally {
      cjsFs.readFileSync = cjsOrig;
    }
    expect(Date.now() - started).toBeLessThan(2000);
    expect(transcriptReads).toBe(0);

    const written = JSON.parse(
      fs.readFileSync(path.join(cwd, '.monomind', 'metrics', 'token-summary.json'), 'utf-8'),
    );
    expect(written).toMatchObject(totals);
  });

  it('injectGodNodesContext drops [MONOGRAPH_ACTIVE] and live node/edge counts, keeping stale-graph warning', async () => {
    const { openDb } = await import('../../packages/@monomind/monograph/dist/src/index.js');
    const { execFileSync } = require('node:child_process');
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-graph-'));
    try {
      execFileSync('git', ['init', '-q'], { cwd: repo });
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo });
      fs.writeFileSync(path.join(repo, 'a.ts'), 'export const a = 1;\n');
      execFileSync('git', ['add', 'a.ts'], { cwd: repo });
      execFileSync('git', ['commit', '-q', '-m', 'c1'], { cwd: repo });
      const c1 = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
      fs.writeFileSync(path.join(repo, 'a.ts'), 'export const a = 2;\n');
      execFileSync('git', ['add', 'a.ts'], { cwd: repo });
      execFileSync('git', ['commit', '-q', '-m', 'c2'], { cwd: repo });

      fs.mkdirSync(path.join(repo, 'node_modules', '@monoes'), { recursive: true });
      fs.symlinkSync(
        path.resolve(__dirname, '../../packages/@monomind/monograph'),
        path.join(repo, 'node_modules', '@monoes', 'monograph'),
      );
      fs.mkdirSync(path.join(repo, '.monomind'), { recursive: true });
      const db = openDb(path.join(repo, '.monomind', 'monograph.db'));
      db.exec(`
        INSERT INTO nodes (id, name, label, file_path) VALUES ('n1', 'runAction', 'Function', 'a.ts');
        INSERT INTO nodes (id, name, label, file_path) VALUES ('n2', 'helper', 'Function', 'a.ts');
        INSERT INTO edges (id, source_id, target_id, relation) VALUES ('e1', 'n1', 'n2', 'CALLS');
        INSERT OR REPLACE INTO index_meta (key, value) VALUES ('last_commit_hash', '${c1}');
      `);
      db.close();

      const prevProjDir = process.env.CLAUDE_PROJECT_DIR;
      process.env.CLAUDE_PROJECT_DIR = repo;
      const monoPath = path.resolve(__dirname, '../../.claude/helpers/utils/monograph.cjs');
      delete require.cache[monoPath];
      const { injectGodNodesContext } = require(monoPath);
      const lines = [];
      const orig = console.log;
      console.log = (...a) => lines.push(a.join(' '));
      try {
        injectGodNodesContext(repo);
      } finally {
        console.log = orig;
        if (prevProjDir === undefined) delete process.env.CLAUDE_PROJECT_DIR;
        else process.env.CLAUDE_PROJECT_DIR = prevProjDir;
        delete require.cache[monoPath];
      }
      const out = lines.join('\n');
      expect(out).not.toContain('[MONOGRAPH_ACTIVE]');
      expect(out).not.toContain('[MONOGRAPH_CONTEXT]');
      expect(out).not.toContain('nodes ·');
      expect(out).toContain('behind');
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});
