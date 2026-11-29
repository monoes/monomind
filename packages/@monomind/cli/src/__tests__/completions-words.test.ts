/**
 * Every top-level word the generated completion scripts offer must be a
 * registered command or alias. `help` and `version` were offered, but
 * `monomind help` / `monomind version` answer "Unknown command".
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { completionsCommand } from '../commands/completions.js';
import { hasCommand } from '../commands/index.js';
import type { CommandContext } from '../types.js';

async function generate(shell: string): Promise<string> {
  const chunks: string[] = [];
  vi.spyOn(process.stdout, 'write').mockImplementation((s: string | Uint8Array) => {
    chunks.push(String(s));
    return true;
  });
  const sub = completionsCommand.subcommands?.find((c) => c.name === shell);
  const ctx: CommandContext = {
    args: [],
    flags: { _: [] },
    cwd: process.cwd(),
    interactive: false,
  };
  await sub?.action?.(ctx);
  vi.restoreAllMocks();
  return chunks.join('');
}

function topLevelWords(shell: string, script: string): string[] {
  if (shell === 'bash') {
    return (script.match(/local commands="([^"]*)"/)?.[1] ?? '').split(' ').filter(Boolean);
  }
  if (shell === 'zsh') {
    const block = script.match(/commands=\(\n([\s\S]*?)\n\s*\)/)?.[1] ?? '';
    return [...block.matchAll(/'([^':]+):/g)].map((m) => m[1]);
  }
  if (shell === 'fish') {
    return [...script.matchAll(/__fish_use_subcommand" -a "([^"]+)"/g)].map((m) => m[1]);
  }
  const block = script.match(/\$script:MonomindCommands = @\(([\s\S]*?)\)/)?.[1] ?? '';
  return [...block.matchAll(/'([^']+)'/g)].map((m) => m[1]);
}

describe('completion scripts offer only real top-level commands', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each(['bash', 'zsh', 'fish', 'powershell'])('%s', async (shell) => {
    const words = topLevelWords(shell, await generate(shell));
    expect(words.length).toBeGreaterThan(10);
    expect(words.filter((w) => !hasCommand(w))).toEqual([]);
  });
});
