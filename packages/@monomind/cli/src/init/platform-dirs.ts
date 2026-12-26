// packages/@monomind/cli/src/init/platform-dirs.ts
/**
 * #372: which non-Claude directories an init run may create. `.gemini/` is
 * Antigravity/Gemini's; `.agents/` (skills + shared_instructions.md) is the
 * shared root Codex, OpenCode, Kimi and other agents read. Claude Code reads
 * neither, so `--target claude` must not add them to a user's repo.
 * `selectedPlatforms` absent (a programmatic caller predating adapter
 * selection) keeps the legacy behavior: create both.
 */

import type { InitOptions } from './types.js';

type Selection = Pick<InitOptions, 'selectedPlatforms' | 'platformTrees'> & {
  components?: Partial<
    Pick<InitOptions['components'], 'opencode' | 'kimicode' | 'cline' | 'qwen' | 'crush'>
  >;
};

export function wantsGeminiDirs(options: Selection): boolean {
  if (options.platformTrees) return options.platformTrees.includes('gemini');
  const sel = options.selectedPlatforms;
  return !sel || sel.some((p) => p === 'antigravity' || p === 'gemini');
}

export function wantsAgentsDirs(options: Selection): boolean {
  if (options.platformTrees) return options.platformTrees.includes('agents');
  const sel = options.selectedPlatforms;
  return !sel || sel.some((p) => p !== 'claude');
}

/**
 * Skip `.claude/skills/` only for non-Claude targets proven not to read it
 * (codex, antigravity/gemini, aider). Keep copying `.claude/skills/` when
 * Claude is selected, when `selectedPlatforms` is empty/absent (programmatic
 * callers or opt-in targets like cline/qwen/crush), or when a target writer
 * converts from `.claude/skills/` (opencode, kimicode).
 */
export function wantsClaudeSkills(options: Selection): boolean {
  const c = options.components;
  if (c?.opencode || c?.kimicode || c?.cline || c?.qwen || c?.crush) return true;
  const sel = options.selectedPlatforms;
  if (!sel || sel.length === 0) return true;
  return sel.some((p) => p === 'claude' || p === 'opencode' || p === 'kimi');
}
