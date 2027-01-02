/**
 * Tests for SessionStart UX improvements:
 *  - Proposal 4: one-time semantic memory setup hint when the local embedding
 *    model is missing (no auto-download).
 *  - Proposal 5b: skip the auto-generated monomind-block in
 *    .agents/shared_instructions.md when CLAUDE.md already carries the
 *    monomind-block:claude-md rules, while keeping custom rules outside it.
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
    const hint = first.find((l) => l.includes('[MEMORY_SETUP]'));
    expect(hint).toBeTruthy();
    expect(hint).toContain('monomind download-embeddings');

    const second = await runRestore(tmpDir, { hookInput: { source: 'startup' } });
    expect(second.find((l) => l.includes('[MEMORY_SETUP]'))).toBeUndefined();
  });

  it('stays quiet when the local embedding model is already cached on disk', async () => {
    writeFakeModel(
      path.join(process.env.MONOMIND_HOME, 'models'),
      'Alibaba-NLP/gte-modernbert-base',
    );
    const lines = await runRestore(tmpDir, { hookInput: { source: 'startup' } });
    expect(lines.find((l) => l.includes('[MEMORY_SETUP]'))).toBeUndefined();
  });

  it('stays quiet when MONOMIND_NO_LOCAL_EMBEDDINGS=1 or on compact', async () => {
    process.env.MONOMIND_NO_LOCAL_EMBEDDINGS = '1';
    const disabled = await runRestore(tmpDir, { hookInput: { source: 'startup' } });
    expect(disabled.find((l) => l.includes('[MEMORY_SETUP]'))).toBeUndefined();

    delete process.env.MONOMIND_NO_LOCAL_EMBEDDINGS;
    const compact = await runRestore(tmpDir, { hookInput: { source: 'compact' } });
    expect(compact.find((l) => l.includes('[MEMORY_SETUP]'))).toBeUndefined();
  });

  it('names --tier fast when MONOMIND_EMBEDDING_TIER=fast', async () => {
    process.env.MONOMIND_EMBEDDING_TIER = 'fast';
    const lines = await runRestore(tmpDir, { hookInput: { source: 'startup' } });
    const hint = lines.find((l) => l.includes('[MEMORY_SETUP]'));
    expect(hint).toContain('monomind download-embeddings --tier fast');
  });
});

describe('SessionStart skips duplicated CLAUDE.md shared-instructions block', () => {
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
    '## Critical Constraints',
    '- NEVER hardcode or commit API keys, secrets or `.env` files.',
    '<!-- /monomind-block:shared-instructions -->',
  ].join('\n');

  const GENERATED_CLAUDE = [
    '<!-- monomind-block:claude-md -->',
    '# Claude Code Configuration - Monomind',
    '## Security Rules',
    '- NEVER hardcode or commit API keys, secrets or .env files',
    '<!-- /monomind-block:claude-md -->',
  ].join('\n');

  it('does not re-inject the generated shared-instructions block when CLAUDE.md already has monomind-block:claude-md', async () => {
    fs.writeFileSync(path.join(tmpDir, 'CLAUDE.md'), GENERATED_CLAUDE);
    fs.writeFileSync(path.join(tmpDir, '.agents', 'shared_instructions.md'), GENERATED_SHARED);

    const lines = await runRestore(tmpDir, { hookInput: { source: 'startup' } });
    const out = lines.join('\n');
    expect(out).not.toContain('[SHARED_INSTRUCTIONS]');
    expect(out).not.toContain('Shared Agent Instructions');
  });

  it('injects only user-added rules outside monomind-block:shared-instructions when CLAUDE.md has the managed block', async () => {
    fs.writeFileSync(path.join(tmpDir, 'CLAUDE.md'), GENERATED_CLAUDE);
    fs.writeFileSync(
      path.join(tmpDir, '.agents', 'shared_instructions.md'),
      `${GENERATED_SHARED}\n\n## Project Rules\n- Put Fixes #N in commit bodies.\n`,
    );

    const lines = await runRestore(tmpDir, { hookInput: { source: 'startup' } });
    const out = lines.join('\n');
    expect(out).toContain('Put Fixes #N in commit bodies.');
    expect(out).not.toContain('Shared Agent Instructions');
  });

  it('still restores full shared instructions after compaction', async () => {
    fs.writeFileSync(path.join(tmpDir, 'CLAUDE.md'), GENERATED_CLAUDE);
    fs.writeFileSync(path.join(tmpDir, '.agents', 'shared_instructions.md'), GENERATED_SHARED);

    const lines = await runRestore(tmpDir, { hookInput: { source: 'compact' } });
    expect(lines.join('\n')).toContain('Shared Agent Instructions');
  });
});
