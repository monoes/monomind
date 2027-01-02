import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CODEX_STATUS_LINE_ITEMS,
  generateCodexAgentsMd,
  generateCodexConfig,
  generateCodexHookScript,
} from '../init/codex-generator.js';
import { DEFAULT_INIT_OPTIONS, detectPlatform, type InitResult } from '../init/types.js';
import { writeCodexFiles } from '../init/write-codex.js';

const temporaryDirs: string[] = [];

afterEach(() => {
  for (const dir of temporaryDirs.splice(0)) fs.rmSync(dir, { force: true, recursive: true });
});

function createResult(): InitResult {
  return {
    success: true,
    platform: detectPlatform(),
    created: { directories: [], files: [] },
    updated: [],
    skipped: [],
    removed: [],
    errors: [],
    summary: { agentsCount: 0, commandsCount: 0, hooksEnabled: 0, skillsCount: 0 },
  };
}

function codexOptions(targetDir = '/tmp/project') {
  return {
    ...DEFAULT_INIT_OPTIONS,
    targetDir,
    components: { ...DEFAULT_INIT_OPTIONS.components, codex: true },
  };
}

describe('Codex init artifacts', () => {
  it('generates a project-scoped MCP configuration with graph-gate hooks', () => {
    const config = generateCodexConfig(codexOptions());

    expect(config).toContain('[mcp_servers.monomind]');
    expect(config).toContain('[features]');
    expect(config).toContain('[[hooks.PreToolUse]]');
    expect(config).toContain('[[hooks.PostToolUse]]');
    expect(config).toContain('command = "npx"');
    expect(config).toContain('"monomind"');
    expect(config).toContain('env = {');
    expect(config).toContain('[tui]');
    expect(config).toContain(
      `status_line = [${CODEX_STATUS_LINE_ITEMS.map((item) => `"${item}"`).join(', ')}]`,
    );
  });

  it('renders Codex hooks when the target is selected', () => {
    const config = generateCodexConfig(codexOptions());

    expect(config).toContain('hooks = true');
    expect(config).toContain('[[hooks.PreToolUse]]');
    expect(config).toContain('[[hooks.PostToolUse]]');
    expect(config).toContain('.codex/hooks/monomind-hook.cjs');
  });

  it('generates a Codex hook adapter for the shared Monomind runtime', () => {
    const script = generateCodexHookScript();

    expect(script).toContain('hook_event_name');
    expect(script).toContain('pre-bash');
    expect(script).toContain('pre-write');
    expect(script).toContain('post-edit');
    expect(script).toContain('session-restore');
    expect(script).toContain('session-end');
    expect(script).toContain(
      'eventName === "SessionStart" || eventName === "SessionEnd" ? 2500 : 5000',
    );
    expect(script).toContain('hook-handler.cjs');
  });

  it('repairs an incomplete native-hook marker in an existing Codex config', async () => {
    const targetDir = fs.mkdtempSync(path.join(os.tmpdir(), 'monomind-codex-'));
    temporaryDirs.push(targetDir);
    const codexDir = path.join(targetDir, '.codex');
    fs.mkdirSync(codexDir);
    fs.writeFileSync(path.join(codexDir, 'config.toml'), '[tui]\n# monomind:start native-hooks\n');

    await writeCodexFiles(targetDir, { ...codexOptions(targetDir), force: true }, createResult());

    const config = fs.readFileSync(path.join(codexDir, 'config.toml'), 'utf8');
    expect(config).toContain('[features]\nhooks = true');
    expect(config).toContain('[[hooks.PreToolUse]]');
    expect(config).toContain('# monomind:end native-hooks');
    expect(fs.existsSync(path.join(codexDir, 'hooks', 'monomind-hook.cjs'))).toBe(true);
  });

  it('generates Codex instructions with Monomind workflows', () => {
    const agents = generateCodexAgentsMd();

    expect(agents).toContain('.codex/config.toml');
    expect(agents).toContain('monomind org run <name>');
    expect(agents).toContain('.agents/shared_instructions.md');
    expect(agents).toContain('native footer');
    expect(agents).toContain('Use `monograph_impact` for callers and tests to run');
    expect(agents).not.toMatch(/before using grep|ALWAYS call/i);
    expect(agents).toContain('native PreToolUse hook');
  });

  it('marks stdout as discarded on Codex SessionStart so one-time notices are not consumed', () => {
    const targetDir = fs.mkdtempSync(path.join(os.tmpdir(), 'monomind-codex-sr-'));
    temporaryDirs.push(targetDir);
    const helpersDir = path.join(targetDir, '.claude', 'helpers');
    fs.mkdirSync(helpersDir, { recursive: true });
    const envOut = path.join(targetDir, 'seen-env.json');
    fs.writeFileSync(
      path.join(helpersDir, 'hook-handler.cjs'),
      `'use strict';
const fs = require('fs');
fs.writeFileSync(${JSON.stringify(envOut)}, JSON.stringify({
  arg: process.argv[2],
  discarded: process.env.MONOMIND_HOOK_STDOUT_DISCARDED,
}));
process.stdin.resume();
process.stdin.on('end', () => process.exit(0));
`,
    );
    const bridge = path.join(targetDir, 'monomind-hook.cjs');
    fs.writeFileSync(bridge, generateCodexHookScript());
    const env = { ...process.env };
    delete env.MONOMIND_HOOK_STDOUT_DISCARDED;

    const sr = spawnSync(process.execPath, [bridge], {
      input: JSON.stringify({ hook_event_name: 'SessionStart', cwd: targetDir }),
      encoding: 'utf8',
      env,
      timeout: 15000,
    });
    expect(sr.status).toBe(0);
    expect(JSON.parse(fs.readFileSync(envOut, 'utf8'))).toEqual({
      arg: 'session-restore',
      discarded: '1',
    });

    const pre = spawnSync(process.execPath, [bridge], {
      input: JSON.stringify({
        hook_event_name: 'PreToolUse',
        tool_name: 'shell_command',
        tool_input: { command: 'ls' },
        cwd: targetDir,
      }),
      encoding: 'utf8',
      env,
      timeout: 15000,
    });
    expect(pre.status).toBe(0);
    expect(JSON.parse(fs.readFileSync(envOut, 'utf8'))).toEqual({
      arg: 'pre-bash',
    });
  });
});
