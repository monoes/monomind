/**
 * The "Coding System Integrations" rows of `init`'s summary, from what the run
 * left on disk: a file init kept as the user had it is not listed as written.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { readGeneratedBlock } from '../init/managed-block.js';
import { wantsAgentsDirs, wantsGeminiDirs } from '../init/platform-dirs.js';
import { settingsHookStatus } from '../init/settings-hook-status.js';
import type { InitOptions, InitResult } from '../init/types.js';
import { hasManagedMarker } from '../platform-adapters/merge.js';

const readOrNull = (file: string): string | null => {
  try {
    return fs.readFileSync(file, 'utf-8');
  } catch {
    return null;
  }
};

function claudeMdRow(targetDir: string): string {
  const text = readOrNull(path.join(targetDir, 'CLAUDE.md'));
  if (text === null) return 'not written';
  if (readGeneratedBlock(text, 'claude-md') !== null) return 'Swarm guidance & configuration';
  return hasManagedMarker(text, 'instructions:claude')
    ? "your file kept; monomind's short block only"
    : 'left unchanged (no monomind block)';
}

function settingsRow(options: InitOptions): string {
  const status = settingsHookStatus(options);
  if (!status.readable) return '.claude/settings.json left unchanged (could not be read)';
  return status.missing
    ? '.claude/settings.json (your hooks kept; monomind hooks not added)'
    : '.claude/settings.json';
}

/** Whether the project's `.mcp.json` registers the monomind server. */
export function mcpRow(targetDir: string): string {
  try {
    const text = fs.readFileSync(path.join(targetDir, '.mcp.json'), 'utf-8');
    if (JSON.parse(text)?.mcpServers?.monomind) return '.mcp.json';
    return '.mcp.json left unchanged (no monomind server)';
  } catch {
    return '.mcp.json left unchanged (could not be read)';
  }
}

export function integrationRows(options: InitOptions, summary?: InitResult['summary']): string[] {
  const { components, targetDir } = options;
  const count = (n: number | undefined) => n ?? 0;
  return [
    components.claudeMd ? `CLAUDE.md:   ${claudeMdRow(targetDir)}` : '',
    components.settings ? `Settings:    ${settingsRow(options)}` : '',
    components.skills
      ? `Skills:      ${[
          '.claude/skills/',
          wantsGeminiDirs(options) ? '.gemini/skills/' : '',
          wantsAgentsDirs(options) ? '.agents/skills/' : '',
        ]
          .filter(Boolean)
          .join(', ')} (${count(summary?.skillsCount)} skills)`
      : '',
    components.commands
      ? `Commands:    .claude/commands/ (${count(summary?.commandsCount)} commands)`
      : '',
    components.agents ? `Agents:      .claude/agents/ (${count(summary?.agentsCount)} agents)` : '',
    components.helpers ? `Helpers:     .claude/helpers/` : '',
    components.mcp ? `MCP:         ${mcpRow(targetDir)}` : '',
    components.antigravity ? `Antigravity: GEMINI.md + .gemini/` : '',
    components.opencode ? `OpenCode:    opencode.json + .opencode/` : '',
    components.kimicode ? `Kimi Code:   .kimi-code/` : '',
    components.codex ? `Codex:       .codex/config.toml + AGENTS.md` : '',
  ].filter(Boolean);
}
