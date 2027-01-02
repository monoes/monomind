/**
 * Tests for SessionStart UX improvements:
 *  - One-time semantic memory setup hint when the local embedding model is
 *    missing (no auto-download), without being consumed by stdout-discarding
 *    bridges (Codex SessionStart).
 *  - Shared instructions are injected intact without stripping managed blocks
 *    when CLAUDE.md exists or mentions monomind-block markers.
 */

import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const HANDLER_PATH = path.resolve(
  __dirname,
  '../../.claude/helpers/handlers/session-restore-handler.cjs',
);

const savedEnv = {
  MONOMIND_HOOK_QUIET: process.env.MONOMIND_HOOK_QUIET,
  MONOMIND_HOOK_STDOUT_DISCARDED: process.env.MONOMIND_HOOK_STDOUT_DISCARDED,
  MONOMIND_HOME: process.env.MONOMIND_HOME,
  MONOMIND_NO_LOCAL_EMBEDDINGS: process.env.MONOMIND_NO_LOCAL_EMBEDDINGS,
  MONOMIND_EMBEDDING_TIER: process.env.MONOMIND_EMBEDDING_TIER,
  MONOMIND_EMBEDDING_MODEL: process.env.MONOMIND_EMBEDDING_MODEL,
  MONOMIND_SDK_AGENT: process.env.MONOMIND_SDK_AGENT,
  MONOMIND_OFFLINE: process.env.MONOMIND_OFFLINE,
};

function restoreEnv() {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

function makeHCtx(cwd, overrides = {}) {
  return {
    hookInput: {},
    session: { restore: () => true },
    intelligence: null,
    CWD: cwd,
    helpersDir: cwd,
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

async function runRestore(cwd, overrides = {}) {
  delete require.cache[HANDLER_PATH];
  const handler = require(HANDLER_PATH);
  const lines = [];
  const origLog = console.log;
  const origWarn = console.warn;
  console.log = (...a) => lines.push(a.join(' '));
  console.warn = (...a) => lines.push(a.join(' '));
  try {
    await handler.handleRestore(makeHCtx(cwd, overrides));
  } finally {
    console.log = origLog;
    console.warn = origWarn;
  }
  return lines;
}

function writeFakeModel(cacheDir, modelId) {
  const dir = path.join(cacheDir, modelId);
  fs.mkdirSync(path.join(dir, 'onnx'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'config.json'), '{}');
  fs.writeFileSync(path.join(dir, 'tokenizer.json'), '{}');
  fs.writeFileSync(path.join(dir, 'tokenizer_config.json'), '{}');
  fs.writeFileSync(path.join(dir, 'onnx', 'model_quantized.onnx'), Buffer.alloc(1_000_001));
}

describe('SessionStart one-time semantic memory setup hint', () => {
  let tmpDir;
  let fakeHome;

  beforeEach(() => {
    restoreEnv();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-mem-hint-'));
    fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-mem-home-'));
    fs.mkdirSync(path.join(tmpDir, '.monomind'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, '.claude'), { recursive: true });
    process.env.MONOMIND_HOME = path.join(fakeHome, '.monomind');
    delete process.env.MONOMIND_NO_LOCAL_EMBEDDINGS;
    delete process.env.MONOMIND_EMBEDDING_TIER;
    delete process.env.MONOMIND_EMBEDDING_MODEL;
    delete process.env.MONOMIND_SDK_AGENT;
    delete process.env.MONOMIND_OFFLINE;
    delete process.env.MONOMIND_HOOK_STDOUT_DISCARDED;
    // Default init sets MONOMIND_HOOK_QUIET=1; hint must still reach the user once.
    process.env.MONOMIND_HOOK_QUIET = '1';
  });

  afterEach(() => {
    restoreEnv();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(fakeHome, { recursive: true, force: true });
  });

  it('prints a one-time setup hint when the embedding model is missing, and not a second time', async () => {
    const first = await runRestore(tmpDir, { hookInput: { source: 'startup' } });
    const hint = first.find((l) => l.includes('[SEMANTIC_SETUP]'));
    expect(hint).toBeTruthy();
    expect(hint).toContain('monomind download-embeddings');

    const second = await runRestore(tmpDir, { hookInput: { source: 'startup' } });
    expect(second.find((l) => l.includes('[SEMANTIC_SETUP]'))).toBeUndefined();
  });

  it('stays quiet when the local embedding model is already cached on disk', async () => {
    writeFakeModel(
      path.join(process.env.MONOMIND_HOME, 'models'),
      'Alibaba-NLP/gte-modernbert-base',
    );
    const lines = await runRestore(tmpDir, { hookInput: { source: 'startup' } });
    expect(lines.find((l) => l.includes('[SEMANTIC_SETUP]'))).toBeUndefined();
  });

  it('stays quiet when MONOMIND_NO_LOCAL_EMBEDDINGS=1 or on compact', async () => {
    process.env.MONOMIND_NO_LOCAL_EMBEDDINGS = '1';
    const disabled = await runRestore(tmpDir, { hookInput: { source: 'startup' } });
    expect(disabled.find((l) => l.includes('[SEMANTIC_SETUP]'))).toBeUndefined();

    delete process.env.MONOMIND_NO_LOCAL_EMBEDDINGS;
    const compact = await runRestore(tmpDir, { hookInput: { source: 'compact' } });
    expect(compact.find((l) => l.includes('[SEMANTIC_SETUP]'))).toBeUndefined();
  });

  it('names --tier fast when MONOMIND_EMBEDDING_TIER=fast', async () => {
    process.env.MONOMIND_EMBEDDING_TIER = 'fast';
    const lines = await runRestore(tmpDir, { hookInput: { source: 'startup' } });
    const hint = lines.find((l) => l.includes('[SEMANTIC_SETUP]'));
    expect(hint).toContain('monomind download-embeddings --tier fast');
  });

  it('does not consume the one-time marker when stdout is discarded (e.g. Codex SessionStart)', async () => {
    process.env.MONOMIND_HOOK_STDOUT_DISCARDED = '1';
    const codexLines = await runRestore(tmpDir, { hookInput: { source: 'startup' } });
    expect(codexLines.find((l) => l.includes('[SEMANTIC_SETUP]'))).toBeUndefined();
    expect(
      fs.existsSync(path.join(tmpDir, '.monomind', 'notices', 'semantic-memory-setup.json')),
    ).toBe(false);

    // Subsequent Claude Code SessionStart still sees the one-time setup hint.
    delete process.env.MONOMIND_HOOK_STDOUT_DISCARDED;
    const claudeLines = await runRestore(tmpDir, { hookInput: { source: 'startup' } });
    expect(claudeLines.find((l) => l.includes('[SEMANTIC_SETUP]'))).toContain(
      'monomind download-embeddings',
    );
  });
});

describe('SessionStart injects shared_instructions.md without stripping managed blocks', () => {
  let tmpDir;
  let fakeHome;

  beforeEach(() => {
    restoreEnv();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-dup-'));
    fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-dup-home-'));
    fs.mkdirSync(path.join(tmpDir, '.monomind'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, '.claude'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, '.agents'), { recursive: true });
    process.env.MONOMIND_HOME = path.join(fakeHome, '.monomind');
    process.env.MONOMIND_NO_LOCAL_EMBEDDINGS = '1';
    delete process.env.MONOMIND_HOOK_QUIET;
  });

  afterEach(() => {
    restoreEnv();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(fakeHome, { recursive: true, force: true });
  });

  const GENERATED_SHARED = [
    '<!-- monomind-block:shared-instructions -->',
    '# demo — Shared Agent Instructions',
    'Stack: TypeScript + pnpm',
    '## Critical Constraints',
    '- NEVER hardcode or commit API keys, secrets or `.env` files.',
    '- Always use parameterized SQL.',
    '- NEVER run migrations against prod',
    '## Handoff Context',
    '- Stop if blocked and search memory first.',
    '<!-- /monomind-block:shared-instructions -->',
  ].join('\n');

  const GENERATED_CLAUDE = [
    '<!-- monomind-block:claude-md -->',
    '# Claude Code Configuration - Monomind',
    '## Security Rules',
    '- NEVER hardcode or commit API keys, secrets or .env files',
    '<!-- /monomind-block:claude-md -->',
  ].join('\n');

  it('preserves user rules edited inside monomind-block:shared-instructions and unique generated content', async () => {
    fs.writeFileSync(path.join(tmpDir, 'CLAUDE.md'), GENERATED_CLAUDE);
    fs.writeFileSync(path.join(tmpDir, '.agents', 'shared_instructions.md'), GENERATED_SHARED);

    const lines = await runRestore(tmpDir, { hookInput: { source: 'startup' } });
    const out = lines.join('\n');
    expect(out).toContain('[SHARED_INSTRUCTIONS]');
    expect(out).toContain('NEVER run migrations against prod');
    expect(out).toContain('Always use parameterized SQL.');
    expect(out).toContain('Handoff Context');
  });

  it('preserves prose mentioning monomind-block:shared-instructions outside the block', async () => {
    fs.writeFileSync(path.join(tmpDir, 'CLAUDE.md'), GENERATED_CLAUDE);
    fs.writeFileSync(
      path.join(tmpDir, '.agents', 'shared_instructions.md'),
      [
        'Do not edit inside <!-- monomind-block:shared-instructions --> by hand.',
        '- Always run make check.',
        '',
        GENERATED_SHARED,
      ].join('\n'),
    );

    const lines = await runRestore(tmpDir, { hookInput: { source: 'startup' } });
    const out = lines.join('\n');
    expect(out).toContain('Always run make check.');
    expect(out).toContain('NEVER run migrations against prod');
  });

  it('does not strip shared_instructions.md when CLAUDE.md only mentions the marker in prose', async () => {
    fs.writeFileSync(
      path.join(tmpDir, 'CLAUDE.md'),
      '# Custom Guide\nThis project does not use <!-- monomind-block:claude-md -->.\n',
    );
    fs.writeFileSync(path.join(tmpDir, '.agents', 'shared_instructions.md'), GENERATED_SHARED);

    const lines = await runRestore(tmpDir, { hookInput: { source: 'startup' } });
    const out = lines.join('\n');
    expect(out).toContain('Shared Agent Instructions');
    expect(out).toContain('NEVER run migrations against prod');
  });

  it('still restores full shared instructions after compaction', async () => {
    fs.writeFileSync(path.join(tmpDir, 'CLAUDE.md'), GENERATED_CLAUDE);
    fs.writeFileSync(path.join(tmpDir, '.agents', 'shared_instructions.md'), GENERATED_SHARED);

    const lines = await runRestore(tmpDir, { hookInput: { source: 'compact' } });
    expect(lines.join('\n')).toContain('Shared Agent Instructions');
  });
});
