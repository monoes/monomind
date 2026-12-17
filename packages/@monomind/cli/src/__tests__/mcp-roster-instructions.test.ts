import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { isAdvertisedUnder } from '../mcp-client-roster.js';

/**
 * Claude Code can only call tools that tools/list advertises. Text the package
 * ships that tells an agent to call a tool (CLAUDE.md, generated sections, hook
 * requests) must therefore name only tools in the default roster (#892).
 */
const ROOT = resolve(__dirname, '../../../../..');

/** Files and directories whose text reaches the agent without being asked for. */
const SCANNED = [
  'CLAUDE.md',
  'AGENTS.md',
  'GEMINI.md',
  '.claude/helpers',
  '.claude/commands/mastermind.md',
  '.claude/skills/mastermind-agent-select/SKILL.md',
  'packages/@monomind/cli/src/init',
];

/** Files that also name tools bare, in backticks, as "call this" instructions. */
const BARE_NAME_FILES = [
  'AGENTS.md',
  'GEMINI.md',
  'packages/@monomind/cli/src/init/geminimd-generator.ts',
  'packages/@monomind/cli/src/init/kimi-generator-agents-md.ts',
  '.claude/helpers/handlers/kg-distill-handler.cjs',
  '.claude/helpers/handlers/route-handler.cjs',
  '.claude/commands/mastermind.md',
];

function files(path: string): string[] {
  const abs = join(ROOT, path);
  if (!statSync(abs).isDirectory()) return [abs];
  return readdirSync(abs, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && /\.(md|cjs|mjs|js|ts)$/.test(e.name))
    .map((e) => join(e.parentPath, e.name));
}

function refs(pattern: RegExp, only?: string[]): Map<string, string[]> {
  const found = new Map<string, string[]>();
  for (const abs of (only ?? SCANNED).flatMap(files)) {
    if (abs.includes('__tests__') || abs.endsWith('.test.ts')) continue;
    for (const m of readFileSync(abs, 'utf8').matchAll(pattern)) {
      const name = m[1];
      if (name.endsWith('_') || name.endsWith('-')) continue; // a prefix glob, not a tool
      found.set(name, [...(found.get(name) ?? []), relative(ROOT, abs)]);
    }
  }
  return found;
}

describe('shipped instructions only name advertised tools', () => {
  it('advertises every mcp__monomind__<tool> the shipped text tells the agent to call', () => {
    const found = refs(/mcp__monomind__([a-zA-Z0-9_-]+)/g);
    expect(found.size).toBeGreaterThan(0);
    const hidden = [...found].filter(([n]) => !isAdvertisedUnder(n, {}));
    expect(hidden.map(([n, where]) => `${n}: ${[...new Set(where)].join(', ')}`)).toEqual([]);
  });

  it('advertises every bare tool name the Memory Loop, hooks and hints name', () => {
    const found = refs(
      /\b(memory_[a-z]+(?:_[a-z]+|-[a-z]+)?|knowledge_[a-z]+|org_skill_show)\b/g,
      BARE_NAME_FILES,
    );
    const hidden = [...found].filter(([n]) => !isAdvertisedUnder(n, {}));
    expect(hidden.map(([n, where]) => `${n}: ${[...new Set(where)].join(', ')}`)).toEqual([]);
  });
});
