/**
 * Shipped prompts name only graph tools a model can call: an MCP host offers
 * the listed tools, so a file naming an unlisted one says how to run it.
 */

import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { generateHookHandler } from '../../packages/@monomind/cli/src/init/helpers-hook-handler.js';
import { CORE_ADVERTISED_TOOLS } from '../../packages/@monomind/cli/src/mcp-client-roster.js';
import { allMonographTools } from '../../packages/@monomind/cli/src/mcp-tools/monograph/index.js';
import { injectAiContext } from '../../packages/@monomind/monograph/src/cli/ai-context.js';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const TREES = ['.claude/agents', '.claude/commands', '.claude/skills'];

const hidden = new Set(
  allMonographTools.map((t) => t.name).filter((name) => !CORE_ADVERTISED_TOOLS.has(name)),
);

function markdown(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) return markdown(path);
    return entry.endsWith('.md') ? [path] : [];
  });
}

describe('graph tools named in shipped prompts', () => {
  it('the generated hook handler names listed tools only', () => {
    const named = generateHookHandler().match(/monograph_[a-z_]+/g) ?? [];
    expect(named.length).toBeGreaterThan(0);
    expect(named.filter((name) => !CORE_ADVERTISED_TOOLS.has(name))).toEqual([]);
  });

  it('a file naming an unlisted tool says how to run it', () => {
    const missing = TREES.flatMap((tree) => markdown(join(ROOT, tree))).flatMap((file) => {
      const text = readFileSync(file, 'utf8');
      const named = [...new Set(text.match(/monograph_[a-z_]+/g) ?? [])].filter((n) =>
        hidden.has(n),
      );
      if (named.length === 0 || /mcp exec -t monograph_|MONOGRAPH_MCP_ADVANCED=1/.test(text))
        return [];
      return [`${relative(ROOT, file)}: ${named.join(', ')}`];
    });
    expect(missing).toEqual([]);
  });

  it('the injected context block gives the command with every unlisted tool', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mg-ai-context-'));
    try {
      await injectAiContext({ repoPath: dir, targets: ['claude'] });
      const lines = readFileSync(join(dir, 'CLAUDE.md'), 'utf8').split('\n');
      const bare = lines.filter(
        (line) =>
          (line.match(/monograph_[a-z_]+/g) ?? []).some((name) => hidden.has(name)) &&
          !line.includes('mcp exec -t monograph_'),
      );
      expect(bare).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
