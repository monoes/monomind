/**
 * Values a user set in .claude/settings.json survive the settings merges:
 * `init` (and `init --force`) keeps a user-set MONOMIND_HOOK_QUIET, and
 * `init upgrade` keeps `statusLine.padding`, which Claude Code supports.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_INIT_OPTIONS, detectPlatform, type InitResult } from '../src/init/types.js';
import { mergeSettingsForUpgrade } from '../src/init/upgrade-steps.js';
import { writeSettings } from '../src/init/write-settings.js';

function freshResult(): InitResult {
  return {
    success: true,
    platform: detectPlatform(),
    created: { directories: [], files: [] },
    updated: [],
    skipped: [],
    removed: [],
    errors: [],
    summary: { skillsCount: 0, commandsCount: 0, agentsCount: 0, hooksEnabled: 0 },
  };
}

describe('init keeps a user-set env value', () => {
  let dir: string;
  let settingsPath: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'settings-user-env-'));
    mkdirSync(join(dir, '.claude'), { recursive: true });
    settingsPath = join(dir, '.claude', 'settings.json');
    writeFileSync(settingsPath, JSON.stringify({ env: { MONOMIND_HOOK_QUIET: '0', MINE: 'x' } }));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  for (const force of [false, true]) {
    it(`init${force ? ' --force' : ''} keeps MONOMIND_HOOK_QUIET=0 and adds missing keys`, async () => {
      await writeSettings(dir, { ...DEFAULT_INIT_OPTIONS, targetDir: dir, force }, freshResult());
      const env = JSON.parse(readFileSync(settingsPath, 'utf-8')).env;
      expect(env.MONOMIND_HOOK_QUIET).toBe('0');
      expect(env.MINE).toBe('x');
      expect(env.MONOMIND_HOOKS_ENABLED).toBe('true');
    });
  }

  it('an explicit --agent-teams wins over CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS=0 in the file', async () => {
    writeFileSync(
      settingsPath,
      JSON.stringify({ env: { CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: '0', MONOMIND_HOOK_QUIET: '0' } }),
    );
    await writeSettings(
      dir,
      { ...DEFAULT_INIT_OPTIONS, targetDir: dir, agentTeams: true },
      freshResult(),
    );
    const env = JSON.parse(readFileSync(settingsPath, 'utf-8')).env;
    expect(env.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS).toBe('1');
    expect(env.MONOMIND_HOOK_QUIET).toBe('0');
  });
});

describe('init upgrade keeps statusLine.padding', () => {
  it('keeps padding and still drops fields Claude Code does not support', () => {
    const merged = mergeSettingsForUpgrade({
      statusLine: { type: 'command', command: 'node s.cjs', padding: 2, refreshMs: 5000 },
    }) as { statusLine: Record<string, unknown> };
    expect(merged.statusLine).toEqual({ type: 'command', command: 'node s.cjs', padding: 2 });
  });

  it('adds no padding when there was none', () => {
    const merged = mergeSettingsForUpgrade({
      statusLine: { type: 'command', command: 'node s.cjs' },
    }) as { statusLine: Record<string, unknown> };
    expect(merged.statusLine).not.toHaveProperty('padding');
  });
});
