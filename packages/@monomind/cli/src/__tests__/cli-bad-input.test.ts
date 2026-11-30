// Input the memory and knowledge commands used to accept in silence: a text
// value for a numeric option (`--min-score abc` filtered everything out,
// `memory list -l abc` said "Database not found"), an unknown `--store`, unknown
// MCP surfaces or stores, and `doc ingest --dry-run`, which ingested.

import * as fs from 'node:fs';
import * as os from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { docCommand } from '../commands/doc.js';
import { ingestCommand } from '../commands/doc-ingest.js';
import { memoryCommand } from '../commands/memory.js';
import { knowledgeTools } from '../mcp-tools/knowledge-tools.js';
import type { MCPToolResult } from '../mcp-tools/types.js';
import { output } from '../output.js';
import { CommandParser } from '../parser.js';
import type { Command, CommandContext } from '../types.js';

/** The errors the CLI prints before running `<group> <sub>` with these args. */
const errors = (group: Command, sub: string, ...args: string[]): string[] => {
  const parser = new CommandParser({ allowUnknownFlags: true });
  parser.registerCommand(group);
  const target = group.subcommands?.find((c) => c.name === sub);
  return parser.validateFlags(parser.parse([group.name, sub, ...args]).flags, target);
};

describe('numeric options', () => {
  it.each([
    ['--min-score', 'abc'],
    ['--limit', 'ten'],
    ['--min-score=', ''],
  ])('rejects %s %s', (flag, value) => {
    const args = flag.endsWith('=') ? [`${flag}${value}`] : [flag, value];
    expect(errors(docCommand, 'search', '-q', 'x', ...args)).toEqual([
      expect.stringMatching(/^Invalid value for --(min-score|limit): .*number/),
    ]);
  });

  it('rejects a numeric option with no value', () => {
    expect(errors(docCommand, 'search', '-q', 'x', '--min-score')).toHaveLength(1);
  });

  it('accepts numbers, negative and fractional ones included', () => {
    expect(errors(docCommand, 'search', '-q', 'x', '--min-score', '.5', '-l', '3')).toEqual([]);
    expect(errors(memoryCommand, 'store', '-k', 'k', '--value', 'v', '--ttl', '-1')).toEqual([]);
  });

  it.each(['abc', '0', '-2', '1.5'])('rejects memory list -l %s', (limit) => {
    expect(errors(memoryCommand, 'list', '-l', limit).join(' ')).toMatch(/--limit/);
  });

  it('accepts a whole memory list limit', () => {
    expect(errors(memoryCommand, 'list', '-l', '5')).toEqual([]);
    expect(errors(memoryCommand, 'list')).toEqual([]);
  });
});

describe('doc search --store', () => {
  it('rejects an unknown store', () => {
    expect(errors(docCommand, 'search', '-q', 'x', '--store', 'projct').join(' ')).toMatch(
      /--store: projct.*project, global, all/,
    );
  });

  it.each(['project', 'global', 'all'])('accepts %s', (store) => {
    expect(errors(docCommand, 'search', '-q', 'x', '--store', store)).toEqual([]);
  });
});

describe('knowledge_search', () => {
  const search = async (input: Record<string, unknown>) => {
    const tool = knowledgeTools.find((t) => t.name === 'knowledge_search');
    const result = (await tool?.handler({ query: 'anything', ...input })) as MCPToolResult;
    return { isError: result.isError, body: JSON.parse(String(result.content[0].text)) };
  };

  it.each([
    [{ surfaces: ['bogus'] }, /unknown surface.*bogus.*chunks, kg, rules, memory/i],
    [{ surfaces: ['chunks', 'bogus'] }, /bogus/],
    [{ surfaces: 'chunks' }, /surfaces must be an array/],
    [{ store: 'bogus' }, /unknown store.*bogus.*project, global, all/i],
  ])('rejects %j', async (input, message) => {
    const res = await search(input);
    expect(res.isError).toBe(true);
    expect(res.body.success).toBe(false);
    expect(res.body.error).toMatch(message);
  });
});

describe('doc ingest --dry-run', () => {
  const ORIGINAL_CWD = process.env.MONOMIND_CWD;
  let root = '';
  beforeAll(() => {
    root = fs.mkdtempSync(join(os.tmpdir(), 'mm-dry-run-'));
    fs.mkdirSync(join(root, '.monomind'), { recursive: true });
    fs.writeFileSync(join(root, 'a.md'), '# A\n\nSome text.\n');
    process.env.MONOMIND_CWD = root;
  });
  afterAll(() => {
    if (ORIGINAL_CWD === undefined) delete process.env.MONOMIND_CWD;
    else process.env.MONOMIND_CWD = ORIGINAL_CWD;
  });

  it('fails and writes nothing', async () => {
    const error = vi.spyOn(output, 'printError').mockImplementation(() => {});
    const result = await ingestCommand.action?.({
      args: [join(root, 'a.md')],
      flags: { _: [], dryRun: true },
      cwd: root,
      interactive: false,
    } as unknown as CommandContext);

    expect(result).toMatchObject({ success: false, exitCode: 1 });
    expect(error).toHaveBeenCalledWith(expect.stringMatching(/--dry-run.*nothing was ingested/));
    expect(fs.readdirSync(join(root, '.monomind'))).toEqual([]);
    error.mockRestore();
  });
});
