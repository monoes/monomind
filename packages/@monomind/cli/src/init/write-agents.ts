/**
 * `monomind init --target agents`: AGENTS.md and nothing else — for coder
 * runtimes that read AGENTS.md natively and have no init target of their own
 * (pi, pi-rpc, dsh, grok, copilot, qwen, qwen-rpc, crush). No CLAUDE.md, no
 * `.claude/`, no `.mcp.json`, no `.monomind/` runtime state, no memory
 * database, no code graph: a folder made for one of those runtimes gets only
 * the instruction file it reads. Not part of `--target all`.
 *
 * The content is the runtime-neutral part of the Codex target's AGENTS.md
 * (codex-generator.ts) — without its Codex-only lines (`.codex/config.toml`,
 * status line, native hooks), which would be false in these folders.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { monomindNpx } from '../platform-adapters/renderers/mcp.js';
import { generateCodexAgentsMd } from './codex-generator.js';
import { guardFor } from './file-guard.js';
import { atomicWriteFile } from './fs-helpers.js';
import { generateKimiAgentsMd } from './kimi-generator-agents-md.js';
import { dropLegacyUnmarked, readGeneratedBlock } from './managed-block.js';
import { generateAgentsMd } from './opencode-generator.js';
import type { InitOptions, InitResult } from './types.js';

export function generateAgentsOnlyMd(pin?: string): string {
  const npx = monomindNpx(pin);
  return [
    '# AGENTS.md — Monomind',
    '',
    'When the monomind MCP server is available (tools named `mcp__monomind__*` or',
    '`monomind_*`), use it for code navigation, impact analysis, persistent memory,',
    'and agent routing in this project. If MCP is unavailable, the same features',
    `are available through \`${npx}\` commands.`,
    '',
    '## Code navigation',
    '',
    'Call `monograph_query` or `monograph_brief` before using grep/rg/find for',
    'code exploration. Fall back only when the graph has no relevant results or',
    'has not been built.',
    '',
    '## Memory',
    '',
    'Store durable project insights in Monomind memory and recall prior decisions',
    'before repeating investigation or implementation work.',
    '',
    '## Mesh',
    '',
    'If the tools `mesh_who`, `mesh_send` and `mesh_inbox` are available, other agents on',
    'this host can message you: call `mesh_inbox` at the start of each task.',
    '',
    '## Security',
    '',
    '- Never hardcode secrets or commit `.env` files.',
    '- Validate input at system boundaries.',
    `- Run \`${npx} security scan\` after security-related changes.`,
    '',
  ].join('\n');
}

/** Creates AGENTS.md when absent; an existing one is never touched (with or
 *  without --force/--if-missing — it may be the user's own). */
export function writeAgentsOnly(targetDir: string, options: InitOptions, result: InitResult): void {
  const file = path.join(targetDir, 'AGENTS.md');
  if (fs.existsSync(file)) {
    result.skipped.push('AGENTS.md');
    return;
  }
  atomicWriteFile(file, generateAgentsOnlyMd(options.mcp?.pin));
  result.created.files.push('AGENTS.md');
}

/**
 * One shared AGENTS.md block for every runtime that reads AGENTS.md natively
 * (Codex, OpenCode, Kimi Code, Cline, etc.) — replaces the old three-block
 * per-platform duplication (`agents-md:codex`, `agents-md`, `agents-md:kimi`).
 */
export function generateSharedAgentsMd(pin?: string): string {
  const npx = monomindNpx(pin);
  return [
    '# AGENTS.md — Monomind',
    '',
    'Monomind is wired in as an MCP server (`monomind`). Use its tools for impact analysis,',
    `persistent memory, mesh coordination, and org runs; if MCP is unavailable, use \`${npx}\`.`,
    '',
    '## Code navigation',
    'Use `monograph_impact` for callers and tests to run; grep is fine for locating text.',
    '',
    '## Memory & Mesh',
    'Persist insights with `memory_pattern-store` / `memory_kg_ingest` and recall with `memory_pattern-search` / `memory_kg_search`.',
    'When `mesh_inbox` is available, check it at task start for messages from sibling agents.',
    '',
    '## Security',
    '- Never hardcode secrets or commit `.env` files.',
    '- Validate input at system boundaries.',
    `- Run \`${npx} security scan\` after security-related changes.`,
    '',
    '## Project commands',
    'Build, test, and lint commands live in `.agents/shared_instructions.md`.',
    '',
  ].join('\n');
}

const LEGACY_AGENTS_MARKERS = ['agents-md:codex', 'agents-md:kimi'] as const;

const LEGACY_GENERATORS = [
  generateCodexAgentsMd,
  generateAgentsMd,
  generateKimiAgentsMd,
] as const;

function stripTaggedBlock(text: string, marker: string): string {
  const escaped = marker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(
    `(?:\\r?\\n)?^<!-- monomind-block:${escaped} -->\\r?\\n[\\s\\S]*?^<!-- /monomind-block:${escaped} -->\\r?\\n?`,
    'gm',
  );
  return text.replace(re, '\n').replace(/\n{3,}/g, '\n\n').replace(/^\n+/, '');
}

function hasLegacyOrManagedAgentsBlock(text: string): boolean {
  if (readGeneratedBlock(text, 'agents-md') !== null) return true;
  if (LEGACY_AGENTS_MARKERS.some((m) => readGeneratedBlock(text, m) !== null)) return true;
  return LEGACY_GENERATORS.some((gen) => dropLegacyUnmarked(text, gen()) !== text);
}

function collapseAgentsMdContent(
  file: string,
  original: string,
  targetDir: string,
  options: InitOptions,
  result: InitResult,
): string {
  let content = original;
  // Drop unmarked bodies older releases wrote first.
  for (const gen of LEGACY_GENERATORS) {
    content = dropLegacyUnmarked(content, gen());
  }
  // Collapse legacy per-platform blocks (`agents-md:codex`, `agents-md:kimi`)
  // into the single shared `agents-md` block without touching user prose.
  const hadCodexOrKimi = LEGACY_AGENTS_MARKERS.some((m) => readGeneratedBlock(content, m) !== null);
  for (const marker of LEGACY_AGENTS_MARKERS) {
    content = stripTaggedBlock(content, marker);
  }
  if (hadCodexOrKimi && content.trim() === '') content = '';
  const guard = guardFor(targetDir, options, result);
  const generated = generateSharedAgentsMd(options.mcp?.pin);
  return guard.mergeBlock(file, content, 'agents-md', generated) ?? content;
}

/**
 * The one writer of AGENTS.md for the codex, opencode and kimi targets.
 * Emits a single shared `<!-- monomind-block:agents-md -->` block regardless
 * of how many runtimes are selected, migrating any legacy per-platform blocks
 * without touching user text outside the markers.
 */
export function writeAgentsMd(targetDir: string, options: InitOptions, result: InitResult): void {
  const selected =
    options.components.codex || options.components.opencode || options.components.kimicode;
  if (!selected) return;
  const file = path.join(targetDir, 'AGENTS.md');
  const exists = fs.existsSync(file);
  if (exists && !options.force) {
    result.skipped.push('AGENTS.md');
    return;
  }
  const original = exists ? fs.readFileSync(file, 'utf-8') : '';
  const content = collapseAgentsMdContent(file, original, targetDir, options, result);
  if (content === original) {
    result.skipped.push('AGENTS.md');
    return;
  }
  atomicWriteFile(file, content);
  result.created.files.push('AGENTS.md');
}

/**
 * `init upgrade` migration for existing AGENTS.md files: collapses legacy
 * multi-block (`agents-md:codex`, `agents-md`, `agents-md:kimi`) or unmarked
 * bodies into one shared `agents-md` block without touching user prose.
 * Never creates AGENTS.md when absent.
 */
export function upgradeAgentsMd(
  targetDir: string,
  options: InitOptions,
  result: InitResult,
): boolean {
  const file = path.join(targetDir, 'AGENTS.md');
  if (!fs.existsSync(file)) return false;
  const original = fs.readFileSync(file, 'utf-8');
  if (!hasLegacyOrManagedAgentsBlock(original)) return false;
  const content = collapseAgentsMdContent(file, original, targetDir, options, result);
  if (content === original) return false;
  atomicWriteFile(file, content);
  return true;
}
