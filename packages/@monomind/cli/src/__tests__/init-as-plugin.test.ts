/**
 * Tests for `monomind init --as-plugin`:
 * - skips copying the large `.claude/` asset trees (skills, commands, agents,
 *   helpers, settings, statusline, `.mcp.json`)
 * - still writes project-local `.monomind/` state and `CLAUDE.md`
 * - prints the Claude Code plugin install commands
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { executeInit } from '../init/executor.js';
import { pluginInstallCommands } from '../init/plugin-install.js';
import { resolveInitOptions } from '../init/resolve-options.js';
import { output } from '../output.js';
import type { CommandContext } from '../types.js';

const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function makeCtx(cwd: string, flags: Record<string, unknown> = {}): CommandContext {
  return {
    args: [],
    flags: { _: [], ...flags },
    cwd,
    interactive: false,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('monomind init --as-plugin', () => {
  it('resolveInitOptions disables .claude asset trees and enables asPlugin', () => {
    const dir = makeTempDir('init-as-plugin-opts-');
    const resolved = resolveInitOptions(makeCtx(dir, { 'as-plugin': true, target: 'claude' }), dir);
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;

    expect(resolved.options.asPlugin).toBe(true);
    expect(resolved.options.components.skills).toBe(false);
    expect(resolved.options.components.commands).toBe(false);
    expect(resolved.options.components.agents).toBe(false);
    expect(resolved.options.components.helpers).toBe(false);
    expect(resolved.options.components.settings).toBe(false);
    expect(resolved.options.components.statusline).toBe(false);
    expect(resolved.options.components.mcp).toBe(false);
    expect(resolved.options.components.runtime).toBe(true);
    expect(resolved.options.components.claudeMd).toBe(true);
  });

  it('executeInit with asPlugin skips .claude/ and .mcp.json while creating .monomind/ and CLAUDE.md', async () => {
    const dir = makeTempDir('init-as-plugin-exec-');
    const resolved = resolveInitOptions(
      makeCtx(dir, { 'as-plugin': true, target: 'claude', 'no-graph': true, 'no-memory': true }),
      dir,
    );
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;

    const result = await executeInit({
      ...resolved.options,
      installClaudeCode: false,
      deferDoctor: true,
      noRegister: true,
      interactive: false,
    });

    expect(result.success).toBe(true);
    expect(fs.existsSync(path.join(dir, '.claude'))).toBe(false);
    expect(fs.existsSync(path.join(dir, '.mcp.json'))).toBe(false);
    expect(fs.existsSync(path.join(dir, '.monomind', 'config.yaml'))).toBe(true);
    expect(fs.existsSync(path.join(dir, 'CLAUDE.md'))).toBe(true);
  });

  it('initAction --as-plugin prints plugin install commands and creates no .claude/ tree', async () => {
    const dir = makeTempDir('init-as-plugin-action-');
    const lines: string[] = [];
    vi.spyOn(output, 'writeln').mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(' '));
    });
    vi.spyOn(output, 'printInfo').mockImplementation((msg: string) => {
      lines.push(msg);
    });
    vi.spyOn(output, 'printBox').mockImplementation((msg: string) => {
      lines.push(msg);
    });

    const { initAction } = await import('../commands/init-action.js');
    const res = await initAction(
      makeCtx(dir, {
        'as-plugin': true,
        target: 'claude',
        yes: true,
        'no-start-all': true,
        'no-graph': true,
        'no-watch': true,
        'no-memory': true,
        'no-install': true,
      }),
    );

    expect(res.success).toBe(true);
    expect(fs.existsSync(path.join(dir, '.claude'))).toBe(false);
    expect(fs.existsSync(path.join(dir, '.mcp.json'))).toBe(false);
    expect(fs.existsSync(path.join(dir, '.monomind', 'config.yaml'))).toBe(true);

    const printed = lines.join('\n');
    for (const cmd of pluginInstallCommands()) {
      expect(printed).toContain(cmd);
    }
  });

  it('rejects --as-plugin when Claude Code is not a selected target', () => {
    const dir = makeTempDir('init-as-plugin-codex-');
    const resolved = resolveInitOptions(makeCtx(dir, { 'as-plugin': true, target: 'codex' }), dir);
    expect(resolved.ok).toBe(false);
  });

  it('keeps the MCP config antigravity needs when it is selected too', () => {
    const dir = makeTempDir('init-as-plugin-agy-');
    const resolved = resolveInitOptions(
      makeCtx(dir, { 'as-plugin': true, platforms: 'claude,antigravity' }),
      dir,
    );
    expect(resolved.ok && resolved.options.components.mcp).toBe(true);
  });

  it('installs from the GitHub repository, so relative plugin paths resolve', () => {
    expect(pluginInstallCommands()[0]).toBe(
      'claude plugin marketplace add monoes/monomind --sparse .claude-plugin plugins',
    );
  });
});
