/**
 * Tests for portable project core-memory block (.monomind/memory/core.md),
 * capped strictly at 2 KB (2048 UTF-8 bytes) with atomic patching.
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  CORE_MEMORY_MAX_BYTES,
  coreMemoryPath,
  formatCoreMemoryForInjection,
  patchCoreMemory,
  readCoreMemory,
} from './core-memory.js';

describe('core-memory (.monomind/memory/core.md)', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'mm-core-mem-'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('reports absent file cleanly with 2048-byte budget', () => {
    expect(CORE_MEMORY_MAX_BYTES).toBe(2048);
    const state = readCoreMemory(root);
    expect(state.exists).toBe(false);
    expect(state.content).toBe('');
    expect(state.bytes).toBe(0);
    expect(state.maxBytes).toBe(2048);
    expect(state.path).toBe(coreMemoryPath(root));
  });

  it('creates .monomind/memory/core.md atomically via replace', () => {
    const res = patchCoreMemory(root, {
      mode: 'replace',
      content: '# Project Core\n- Build: pnpm run build\n',
    });
    expect(res.success).toBe(true);
    expect(res.bytes).toBe(Buffer.byteLength('# Project Core\n- Build: pnpm run build\n', 'utf8'));
    expect(res.remainingBytes).toBe(2048 - res.bytes);
    expect(res.hash).toMatch(/^[a-f0-9]{16}$/);
    expect(existsSync(join(root, '.monomind', 'memory', 'core.md'))).toBe(true);
    expect(readCoreMemory(root).content).toBe('# Project Core\n- Build: pnpm run build\n');
  });

  it('patches an exact unique substring atomically', () => {
    patchCoreMemory(root, {
      mode: 'replace',
      content: '- Runtime: Node 20\n- Package manager: pnpm\n',
    });
    const patched = patchCoreMemory(root, {
      mode: 'patch',
      oldText: 'Node 20',
      newText: 'Node 22',
    });
    expect(patched.success).toBe(true);
    expect(patched.content).toBe('- Runtime: Node 22\n- Package manager: pnpm\n');
  });

  it('rejects patch when oldText is missing or ambiguous (>1 match) without modifying file', () => {
    const initial = '- item: foo\n- item: foo\n';
    patchCoreMemory(root, { mode: 'replace', content: initial });

    const missing = patchCoreMemory(root, {
      mode: 'patch',
      oldText: 'nonexistent',
      newText: 'bar',
    });
    expect(missing.success).toBe(false);
    expect(missing.error).toMatch(/not found/i);

    const ambiguous = patchCoreMemory(root, {
      mode: 'patch',
      oldText: 'foo',
      newText: 'bar',
    });
    expect(ambiguous.success).toBe(false);
    expect(ambiguous.error).toMatch(/multiple|ambiguous/i);

    expect(readCoreMemory(root).content).toBe(initial);
  });

  it('appends with newline separation and clears cleanly', () => {
    patchCoreMemory(root, { mode: 'replace', content: 'Line 1' });
    const appended = patchCoreMemory(root, { mode: 'append', content: 'Line 2' });
    expect(appended.success).toBe(true);
    expect(appended.content).toBe('Line 1\nLine 2');

    const cleared = patchCoreMemory(root, { mode: 'clear' });
    expect(cleared.success).toBe(true);
    expect(cleared.content).toBe('');
    expect(cleared.bytes).toBe(0);
  });

  it('strictly enforces the 2048-byte UTF-8 cap (including multi-byte chars) and never writes partial data', () => {
    const ok = 'a'.repeat(2048);
    expect(patchCoreMemory(root, { mode: 'replace', content: ok }).success).toBe(true);

    // 2049 ASCII bytes -> rejected, existing content untouched
    const overAscii = patchCoreMemory(root, { mode: 'replace', content: 'b'.repeat(2049) });
    expect(overAscii.success).toBe(false);
    expect(overAscii.error).toMatch(/2048/);
    expect(overAscii.overflowBytes).toBe(1);
    expect(readCoreMemory(root).content).toBe(ok);

    // 683 3-byte UTF-8 chars = 2049 bytes -> rejected
    const overUtf8 = patchCoreMemory(root, { mode: 'replace', content: '€'.repeat(683) });
    expect(overUtf8.success).toBe(false);
    expect(overUtf8.overflowBytes).toBe(1);
    expect(readCoreMemory(root).content).toBe(ok);
  });

  it('enforces optimistic concurrency via expectedHash', () => {
    const first = patchCoreMemory(root, { mode: 'replace', content: 'v1' });
    const bad = patchCoreMemory(root, {
      mode: 'replace',
      content: 'v2',
      expectedHash: '0000000000000000',
    });
    expect(bad.success).toBe(false);
    expect(bad.conflict).toBe(true);
    expect(readCoreMemory(root).content).toBe('v1');

    const good = patchCoreMemory(root, {
      mode: 'replace',
      content: 'v2',
      expectedHash: first.hash,
    });
    expect(good.success).toBe(true);
    expect(readCoreMemory(root).content).toBe('v2');
  });

  it('rejects null bytes and symlink targets', () => {
    const badNull = patchCoreMemory(root, { mode: 'replace', content: 'abc\0def' });
    expect(badNull.success).toBe(false);
    expect(badNull.error).toMatch(/null/i);

    const outside = join(root, 'outside.md');
    writeFileSync(outside, 'secret');
    mkdirSync(join(root, '.monomind', 'memory'), { recursive: true });
    symlinkSync(outside, join(root, '.monomind', 'memory', 'core.md'));

    const res = patchCoreMemory(root, { mode: 'replace', content: 'overwrite' });
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/symlink/i);
    expect(readFileSync(outside, 'utf8')).toBe('secret');
  });

  it('formats injection block and truncates hand-edited oversized files safely on UTF-8 boundaries', () => {
    expect(formatCoreMemoryForInjection(root)).toBeNull();

    mkdirSync(join(root, '.monomind', 'memory'), { recursive: true });
    // Hand-edited 3000-byte file with multi-byte chars
    writeFileSync(join(root, '.monomind', 'memory', 'core.md'), '€'.repeat(1000), 'utf8');

    const block = formatCoreMemoryForInjection(root);
    expect(block).not.toBeNull();
    expect(block!.truncated).toBe(true);
    expect(Buffer.byteLength(block!.content, 'utf8')).toBeLessThanOrEqual(2048);
    expect(block!.content.includes('\uFFFD')).toBe(false);
  });
});
