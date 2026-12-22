/**
 * Tests for SessionStart injection of `.monomind/memory/core.md` in
 * `.claude/helpers/handlers/session-restore-handler.cjs`.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '../../../../..');
const require = createRequire(import.meta.url);
const savedQuiet = process.env.MONOMIND_HOOK_QUIET;

function makeHCtx(cwd: string) {
  return {
    hookInput: {},
    session: null,
    intelligence: null,
    CWD: cwd,
    helpersDir: cwd,
    runWithTimeout: async (fn: () => unknown) => {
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
  };
}

async function runRestore(cwd: string): Promise<string[]> {
  const handlerPath = join(
    REPO_ROOT,
    '.claude',
    'helpers',
    'handlers',
    'session-restore-handler.cjs',
  );
  delete require.cache[handlerPath];
  const handler = require(handlerPath);
  const lines: string[] = [];
  const origLog = console.log;
  const origWarn = console.warn;
  console.log = (...a: unknown[]) => lines.push(a.join(' '));
  console.warn = (...a: unknown[]) => lines.push(a.join(' '));
  try {
    await handler.handleRestore(makeHCtx(cwd));
  } finally {
    console.log = origLog;
    console.warn = origWarn;
  }
  return lines;
}

describe('SessionStart core-memory injection', () => {
  let root = '';

  beforeEach(() => {
    delete process.env.MONOMIND_HOOK_QUIET;
    root = mkdtempSync(join(tmpdir(), 'mm-sr-core-'));
    mkdirSync(join(root, '.monomind', 'memory'), { recursive: true });
    mkdirSync(join(root, '.claude'), { recursive: true });
  });

  afterEach(() => {
    if (savedQuiet === undefined) delete process.env.MONOMIND_HOOK_QUIET;
    else process.env.MONOMIND_HOOK_QUIET = savedQuiet;
    rmSync(root, { recursive: true, force: true });
  });

  it('emits nothing for core memory when .monomind/memory/core.md is absent', async () => {
    const lines = await runRestore(root);
    expect(lines.some((l) => l.includes('[CORE_MEMORY]'))).toBe(false);
  });

  it('injects .monomind/memory/core.md at SessionStart even when MONOMIND_HOOK_QUIET=1', async () => {
    process.env.MONOMIND_HOOK_QUIET = '1';
    writeFileSync(
      join(root, '.monomind', 'memory', 'core.md'),
      '- Always run pnpm run build before commit\n',
      'utf8',
    );
    const lines = await runRestore(root);
    const joined = lines.join('\n');
    expect(joined).toContain('[CORE_MEMORY]');
    expect(joined).toContain('Always run pnpm run build before commit');
  });

  it('truncates oversized hand-edited core.md to <= 2048 bytes and warns', async () => {
    writeFileSync(join(root, '.monomind', 'memory', 'core.md'), 'A'.repeat(3000), 'utf8');
    const lines = await runRestore(root);
    const joined = lines.join('\n');
    expect(joined).toContain('[CORE_MEMORY_OVERLIMIT]');
    expect(joined).toContain('[CORE_MEMORY]');
    expect(joined).not.toContain('A'.repeat(2500));
  });
});
