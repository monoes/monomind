/**
 * Tests for the `memory_core_patch` MCP tool and its roster visibility.
 */

import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CORE_ADVERTISED_TOOLS, LEAN_ADVERTISED_TOOLS } from '../mcp-client-roster.js';
import { memoryCorePatch } from '../mcp-tools/memory-core-block-tools.js';
import { memoryTools } from '../mcp-tools/memory-tools.js';

describe('memory_core_patch MCP tool', () => {
  const origCwd = process.cwd();
  let root = '';

  beforeAll(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'mm-core-tool-')));
    process.chdir(root);
  });

  afterAll(() => {
    process.chdir(origCwd);
    rmSync(root, { recursive: true, force: true });
  });

  it('is registered in memoryTools and advertised in lean and core rosters', () => {
    expect(memoryTools.some((t) => t.name === 'memory_core_patch')).toBe(true);
    expect(LEAN_ADVERTISED_TOOLS.has('memory_core_patch')).toBe(true);
    expect(CORE_ADVERTISED_TOOLS.has('memory_core_patch')).toBe(true);
  });

  it('supports read, replace, patch, append, clear, and enforces 2 KB cap', async () => {
    const empty = (await memoryCorePatch.handler({ mode: 'read' })) as any;
    expect(empty.success).toBe(true);
    expect(empty.exists).toBe(false);
    expect(empty.maxBytes).toBe(2048);

    const replaced = (await memoryCorePatch.handler({
      mode: 'replace',
      content: '# Core\n- DB: SQLite\n',
    })) as any;
    expect(replaced.success).toBe(true);
    expect(replaced.content).toBe('# Core\n- DB: SQLite\n');

    const patched = (await memoryCorePatch.handler({
      mode: 'patch',
      old_text: 'SQLite',
      new_text: 'SQLite + FTS5',
    })) as any;
    expect(patched.success).toBe(true);
    expect(patched.content).toBe('# Core\n- DB: SQLite + FTS5\n');

    const appended = (await memoryCorePatch.handler({
      mode: 'append',
      content: '- Test: vitest',
    })) as any;
    expect(appended.success).toBe(true);
    expect(appended.content).toContain('- Test: vitest');

    const tooBig = (await memoryCorePatch.handler({
      mode: 'replace',
      content: '- project convention note line\n'.repeat(80),
    })) as any;
    expect(tooBig.success).toBe(false);
    expect(tooBig.error).toMatch(/2048/);

    const cleared = (await memoryCorePatch.handler({ mode: 'clear' })) as any;
    expect(cleared.success).toBe(true);
    expect(cleared.bytes).toBe(0);
  });
});
