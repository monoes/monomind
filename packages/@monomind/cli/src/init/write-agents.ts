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

/** Earlier Kimi AGENTS.md body before recall matched `memory_pattern-search`. */
const legacyKimiAgentsMdBeforeFix = (pin?: string): string =>
  generateKimiAgentsMd(pin).replaceAll('memory_pattern-search', 'memory_kg_search');

const LEGACY_AGENTS_BLOCKS = [
  { marker: 'agents-md:codex', generators: [generateCodexAgentsMd] },
  {
    marker: 'agents-md:kimi',
    generators: [generateKimiAgentsMd, legacyKimiAgentsMdBeforeFix],
  },
] as const;

const ALL_AGENTS_MARKERS = ['agents-md', 'agents-md:codex', 'agents-md:kimi'] as const;

const LEGACY_GENERATORS = [
  generateCodexAgentsMd,
  generateAgentsMd,
  generateKimiAgentsMd,
  legacyKimiAgentsMdBeforeFix,
] as const;

function escapeRe(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Remove ONE matched `<!-- monomind-block:<marker> -->` block and at most one
 * immediately adjoining line break — never touching blank lines or line endings
 * anywhere else in the file.
 */
function stripTaggedBlock(text: string, marker: string): string {
  const escaped = escapeRe(marker);
  const re = new RegExp(
    `^<!-- monomind-block:${escaped} -->\\r?\\n[\\s\\S]*?^<!-- /monomind-block:${escaped} -->(?:\\r?\\n)?`,
    'm',
  );
  const match = re.exec(text);
  if (!match) return text;
  let start = match.index;
  let end = start + match[0].length;
  // Consume at most one extra blank line immediately adjoining the removed block
  // (preferring the separator before it, or a single leading newline when at start).
  if (
    start >= 2 &&
    text.slice(start - 2, start) === '\r\n' &&
    text.slice(start - 4, start - 2) === '\r\n'
  ) {
    start -= 2;
  } else if (start >= 1 && text[start - 1] === '\n' && text[start - 2] === '\n') {
    start -= 1;
  } else if (start === 0) {
    if (text.slice(end, end + 2) === '\r\n') end += 2;
    else if (text[end] === '\n') end += 1;
  }
  return text.slice(0, start) + text.slice(end);
}

/**
 * Validate that every AGENTS.md monomind-block marker is balanced (open/close
 * counts equal, close never precedes open) and appears at most once. Returns a
 * warning message when malformed or duplicated, or null when valid.
 */
function validateAgentsMarkers(text: string): string | null {
  for (const marker of ALL_AGENTS_MARKERS) {
    const escaped = escapeRe(marker);
    const opens = [
      ...text.matchAll(new RegExp(`^<!-- monomind-block:${escaped} -->(?:\\r?\\n|$)`, 'gm')),
    ];
    const closes = [
      ...text.matchAll(new RegExp(`^<!-- /monomind-block:${escaped} -->(?:\\r?\\n|$)`, 'gm')),
    ];
    if (opens.length !== closes.length) {
      return `AGENTS.md: unclosed or unmatched monomind-block:${marker} marker — left untouched.`;
    }
    if (opens.length > 1) {
      return `AGENTS.md: duplicated monomind-block:${marker} marker — left untouched.`;
    }
    if (opens.length === 1 && closes[0]!.index! < opens[0]!.index!) {
      return `AGENTS.md: malformed monomind-block:${marker} marker order — left untouched.`;
    }
  }
  return null;
}

/** Drop unmarked bodies older releases wrote, never looking inside a
 *  `monomind-block`: its text is the guard's to judge. */
function dropUnmarkedOutsideBlocks(text: string): string {
  const block =
    /(^<!-- monomind-block:\S+ -->\r?\n[\s\S]*?^<!-- \/monomind-block:\S+ -->(?:\r?\n)?)/m;
  return text
    .split(block)
    .map((part, i) =>
      i % 2 ? part : LEGACY_GENERATORS.reduce((t, gen) => dropLegacyUnmarked(t, gen()), part),
    )
    .join('');
}

function hasLegacyOrManagedAgentsBlock(text: string): boolean {
  if (validateAgentsMarkers(text) !== null) return true;
  if (readGeneratedBlock(text, 'agents-md') !== null) return true;
  if (LEGACY_AGENTS_BLOCKS.some(({ marker }) => readGeneratedBlock(text, marker) !== null))
    return true;
  return LEGACY_GENERATORS.some((gen) => dropLegacyUnmarked(text, gen()) !== text);
}

function collapseAgentsMdContent(
  file: string,
  original: string,
  targetDir: string,
  options: InitOptions,
  result: InitResult,
): string {
  const guard = guardFor(targetDir, options, result);
  const markerProblem = validateAgentsMarkers(original);
  if (markerProblem) {
    guard.warnings.push(markerProblem);
    return original;
  }

  let content = dropUnmarkedOutsideBlocks(original);
  // Collapse legacy per-platform blocks (`agents-md:codex`, `agents-md:kimi`)
  // through the guard so user edits inside a legacy block are never silently dropped.
  const hadCodexOrKimi = LEGACY_AGENTS_BLOCKS.some(
    ({ marker }) => readGeneratedBlock(content, marker) !== null,
  );
  for (const { marker, generators } of LEGACY_AGENTS_BLOCKS) {
    const expected = generators.flatMap((gen) => [gen(), gen(options.mcp?.pin)]);
    const removed = guard.removeBlock(file, content, marker, expected, (t) =>
      stripTaggedBlock(t, marker),
    );
    if (removed !== null) content = removed;
  }
  if (hadCodexOrKimi && content.trim() === '') content = '';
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
