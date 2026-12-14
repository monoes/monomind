// Shared I/O helpers of the localisation eval (#892): where snapshots live,
// what is stripped from them, and the throwaway HOME every monomind and agent
// process gets (CLAUDE.md, #544).
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const CACHE = process.env.LOC_CACHE || join(tmpdir(), 'mm-loc-892');

/** Removed from every snapshot: agent instructions, hooks, MCP config, local state. */
export const STRIP = [
  'CLAUDE.md',
  'CLAUDE.local.md',
  'AGENTS.md',
  'GEMINI.md',
  'opencode.json',
  '.mcp.json',
  '.claude',
  '.agents',
  '.gemini',
  '.kimi-code',
  '.codex',
  '.cursor',
  '.freebuff',
  '.monomind',
];

/** A throwaway HOME with every XDG directory inside it; MONOMIND_HOME and friends unset. */
export function isolatedEnv(base) {
  const home = mkdtempSync(join(base, 'home-'));
  for (const d of ['data', 'state', 'config', 'cache', 'run']) mkdirSync(join(home, d));
  const env = { ...process.env };
  for (const k of ['MONOMIND_HOME', 'CODEX_HOME', 'PNPM_HOME', 'CLAUDE_CONFIG_DIR']) delete env[k];
  return {
    home,
    env: {
      ...env,
      HOME: home,
      XDG_DATA_HOME: join(home, 'data'),
      XDG_STATE_HOME: join(home, 'state'),
      XDG_CONFIG_HOME: join(home, 'config'),
      XDG_CACHE_HOME: join(home, 'cache'),
      XDG_RUNTIME_DIR: join(home, 'run'),
      MONOMIND_NO_UPDATE_CHECK: '1',
    },
  };
}
