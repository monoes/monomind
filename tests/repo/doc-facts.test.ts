import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { LEAN_ADVERTISED_TOOLS } from '../../packages/@monomind/cli/src/mcp-client-roster.js';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

const DOC_TARGETS = [
  'README.md',
  'doc',
  '.github/SECURITY.md',
  'packages/@monomind/monograph/README.md',
];

const STALE_PATTERNS: Array<[string, RegExp]> = [
  ['Zero grep', /Zero grep/],
  ['22 tools registered', /22 tools registered/],
  ['lists 8 of these', /lists 8 of these/],
  ['13 language grammars', /13 language grammars/],
  ['39 top-level', /39 top-level/],
  ['2.11.x', /2\.11\.x/],
];

function trackedDocFiles(): string[] {
  const out = execFileSync('git', ['ls-files', '-z', '--', ...DOC_TARGETS], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
  return out
    .split('\0')
    .filter(Boolean)
    .filter((f) => f !== 'doc/concepts/security.md')
    .filter((f) => /\.(md|html|txt)$/.test(f));
}

describe('public documentation factual claims', () => {
  const files = trackedDocFiles();

  for (const [label, re] of STALE_PATTERNS) {
    it(`contains no stale "${label}" claim`, () => {
      const hits: string[] = [];
      for (const f of files) {
        const text = readFileSync(join(REPO_ROOT, f), 'utf8');
        text.split('\n').forEach((line, i) => {
          if (re.test(line)) hits.push(`${f}:${i + 1}: ${line.trim().slice(0, 140)}`);
        });
      }
      expect(hits).toEqual([]);
    });
  }

  it('lists every LEAN_ADVERTISED_TOOLS tool in doc/concepts/mcp-server.md and doc/llms.txt', () => {
    const mcpDoc = readFileSync(join(REPO_ROOT, 'doc/concepts/mcp-server.md'), 'utf8');
    const llms = readFileSync(join(REPO_ROOT, 'doc/llms.txt'), 'utf8');
    for (const tool of LEAN_ADVERTISED_TOOLS) {
      expect(mcpDoc, `doc/concepts/mcp-server.md missing ${tool}`).toContain(`\`${tool}\``);
      expect(llms, `doc/llms.txt missing ${tool}`).toContain(`\`${tool}\``);
    }
  });

  it('has no self-contradictions in doc/concepts/mcp-server.md', () => {
    const mcpDoc = readFileSync(join(REPO_ROOT, 'doc/concepts/mcp-server.md'), 'utf8');
    expect(mcpDoc).not.toContain('`memory_pattern-search` (not advertised by default)');
    expect(mcpDoc).not.toContain(
      'Not advertised by default: it is in the `MONOMIND_MCP_PROFILE=core` roster',
    );
    expect(mcpDoc).not.toContain("hard-coded `serverInfo.version` of `'3.0.0'`");
  });

  it('does not advertise unwired Stop-hook wakeup in org-runtime heading', () => {
    const orgDoc = readFileSync(join(REPO_ROOT, 'doc/concepts/org-runtime.md'), 'utf8');
    expect(orgDoc).not.toContain('### Org mailbox bridge & Stop-hook wakeup');
  });

  it('documents running-tool suppression and tool_silent_s in org-runtime lead_watch row', () => {
    const orgDoc = readFileSync(join(REPO_ROOT, 'doc/concepts/org-runtime.md'), 'utf8');
    const row = orgDoc.split('\n').find((l) => l.startsWith('| `lead_watch` |'));
    expect(row).toBeDefined();
    expect(row).toContain('tool_silent_s');
    expect(row).toMatch(/tool call.*running|running tool/i);
  });
});
