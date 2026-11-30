// `doc search --surfaces bogus` only warned and searched the routed surfaces, so
// a typo returned results from places the caller did not ask for. It is refused,
// as the MCP knowledge_search tool refuses it.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { searchDocCommand } from '../commands/doc-search.js';
import { output } from '../output.js';
import type { CommandContext } from '../types.js';

const search = vi.hoisted(() => vi.fn(async () => []));
vi.mock('../knowledge/document-pipeline.js', () => ({ searchKnowledge: search }));

afterEach(() => {
  vi.restoreAllMocks();
  search.mockClear();
});

describe('doc search --surfaces', () => {
  it.each(['bogus', 'chunks,bogus', true])('refuses %s before searching', async (surfaces) => {
    const errors: string[] = [];
    vi.spyOn(output, 'printError').mockImplementation((message) => {
      errors.push(message);
    });

    const result = await searchDocCommand.action?.({
      args: [],
      flags: { query: 'rollback procedure', surfaces, _: [] },
      cwd: process.cwd(),
      interactive: false,
    } as unknown as CommandContext);

    expect(result).toMatchObject({ success: false, exitCode: 1 });
    expect(errors.join()).toContain(String(surfaces).split(',').at(-1));
    expect(errors.join()).toContain('chunks, kg, rules, memory');
    expect(search).not.toHaveBeenCalled();
  });
});
