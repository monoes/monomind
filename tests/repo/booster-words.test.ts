/**
 * Shipped prompts and generated instruction files carry no booster words
 * (MUST, ALWAYS, NEVER, …): current models follow a stated reason better than
 * emphasis. They stay on safety rules and where the word is the subject.
 */

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { generateClaudeMd } from '../../packages/@monomind/cli/src/init/claudemd-generator.js';
import { generateCodexAgentsMd } from '../../packages/@monomind/cli/src/init/codex-generator.js';
import {
  generateGeminiMd,
  generateGeminiRulesMd,
} from '../../packages/@monomind/cli/src/init/geminimd-generator.js';
import { generateKimiAgentsMd } from '../../packages/@monomind/cli/src/init/kimi-generator-agents-md.js';
import { generateAgentsMd } from '../../packages/@monomind/cli/src/init/opencode-generator.js';
import { DEFAULT_INIT_OPTIONS } from '../../packages/@monomind/cli/src/init/types.js';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const TREES = [
  '.claude/agents',
  '.claude/commands',
  '.claude/skills',
  'packages/@monomind/cli/claude-overlay',
  'packages/@monomind/cli/org-skills',
];

const BOOSTER = /\b(MUST|ALWAYS|NEVER|MANDATORY|IMPORTANT)\b/;
/** CRITICAL is also a severity level; only its use as emphasis counts. */
const EMPHATIC_CRITICAL = /\bCRITICAL(\*\*)?\s*(:(?!\s*\d)|—|RULE|STEP|GUIDELINES|UNDERSTANDING)/;
/** A safety rule names what it protects. */
const SAFETY = /secret|credential|private key|key material|\.env|\$HOME|GPL|SQL|Parameterized/i;

/** Files whose subject is the keywords themselves (RFC 2119, prompt advice). */
const VOCABULARY = /org-skills\/(spec-driven-workflow|long-horizon-prompting)\//;
/** Severity labels and headings of a safety example. */
const ALLOWED: Record<string, RegExp> = {
  'org-skills/security-review/SKILL.md': /(FAIL|PASS): (NEVER|ALWAYS)/,
  'org-skills/incident-command-playbook/references/communication_templates.md': /\[SEV1\] CRITICAL/,
  'org-skills/hypothesis-generation/references/security_validation.md': /severity \*\*CRITICAL/,
  '.claude/skills/monodoc/SKILL.md': /a MUST rule/,
};

/** Lines with a booster word, outside code blocks and inline code. */
function boosted(text: string): string[] {
  let fence = '';
  return text.split('\n').filter((line) => {
    const mark = line.match(/^\s*(```+|~~~+)/)?.[1];
    if (mark) {
      if (!fence) fence = mark;
      else if (mark.startsWith(fence)) fence = '';
      return false;
    }
    if (fence) return false;
    const prose = line.replace(/`[^`]*`/g, '');
    return (BOOSTER.test(prose) || EMPHATIC_CRITICAL.test(prose)) && !SAFETY.test(line);
  });
}

// Tracked files only: .claude/skills/monodesign is a gitignored copy of the
// @monoes/monodesign package, which this lint does not cover.
function markdown(): string[] {
  return execFileSync('git', ['ls-files', '-z', '--', ...TREES], { cwd: ROOT, encoding: 'utf8' })
    .split('\0')
    .filter((name) => name.endsWith('.md'));
}

describe('booster words', () => {
  it('shipped skills, agents and commands carry none outside the allowlist', () => {
    const found = markdown().flatMap((name) => {
      if (VOCABULARY.test(name)) return [];
      const allowed = Object.entries(ALLOWED).find(([path]) => name.endsWith(path))?.[1];
      return boosted(readFileSync(join(ROOT, name), 'utf8'))
        .filter((line) => !allowed?.test(line))
        .map((line) => `${name}: ${line.trim()}`);
    });
    expect(found).toEqual([]);
  });

  const options = { ...DEFAULT_INIT_OPTIONS, targetDir: ROOT };
  const generated: Array<[string, string]> = [
    ...(['minimal', 'standard', 'full', 'security', 'performance', 'solo'] as const).map(
      (t): [string, string] => [`CLAUDE.md ${t}`, generateClaudeMd(options, t)],
    ),
    ['Codex AGENTS.md', generateCodexAgentsMd()],
    ['Kimi AGENTS.md', generateKimiAgentsMd()],
    ['opencode AGENTS.md', generateAgentsMd()],
    ['GEMINI.md', generateGeminiMd(options)],
    ['Gemini rules', generateGeminiRulesMd(options)],
    ['this repo CLAUDE.md', readFileSync(join(ROOT, 'CLAUDE.md'), 'utf8')],
  ];

  it.each(generated)('%s: booster words only on safety rules', (_name, text) => {
    expect(boosted(text)).toEqual([]);
  });

  it.each(generated)('%s: no graph-before-grep mandate', (_name, text) => {
    expect(text).not.toMatch(/before (using |running |any )?`?grep|graph.first|grep.last/i);
  });

  it('this repo CLAUDE.md stays under 100 lines', () => {
    expect(readFileSync(join(ROOT, 'CLAUDE.md'), 'utf8').split('\n').length).toBeLessThan(100);
  });
});
