import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { VERCEL_PROVIDERS } from '../orgrt/vercel-providers.js';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../..');

describe('VERCEL_PROVIDERS active default model ids', () => {
  it.each([
    ['google', 'gemini-3.1-pro-preview'],
    ['deepseek', 'deepseek-flash'],
    ['groq', 'openai/gpt-oss-120b'],
  ] as const)('pins %s defaultModel to %s', (vendor, expectedModel) => {
    expect(VERCEL_PROVIDERS[vendor].defaultModel).toBe(expectedModel);
  });

  it('keeps mastermind-createorg SKILL.md aligned with active google and deepseek ids', () => {
    const skill = readFileSync(
      resolve(repoRoot, '.claude/skills/mastermind-createorg/SKILL.md'),
      'utf8',
    );
    expect(skill).toContain('`gemini-3.1-pro-preview`');
    expect(skill).toContain('`deepseek-flash`');
    expect(skill).not.toContain('`deepseek-chat`');
  });
});
