// Memory keys, values and tags are text. The parser turned `--value=-1` into a
// number (and `1.50` into 1.5), `memory store` then threw a TypeError, and the
// process exited 0 because the TypeError carries a `code` but no exit code.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { memoryCommand } from '../commands/memory.js';
import { storeCommand } from '../commands/memory-crud.js';
import { handleCliError } from '../cli-startup.js';
import { output } from '../output.js';
import { CommandParser } from '../parser.js';
import type { CommandContext } from '../types.js';

const parse = (...args: string[]) => {
  const parser = new CommandParser({ allowUnknownFlags: true });
  parser.registerCommand(memoryCommand);
  return parser.parse(['memory', ...args]).flags;
};

afterEach(() => vi.restoreAllMocks());

describe('text options of memory commands', () => {
  it.each([
    '-1',
    '1.50',
    '42',
    'TRUE',
    '1e3',
  ])('keeps --value %s as typed', (value) => {
    expect(parse('store', '-k', 'k', `--value=${value}`).value).toBe(value);
    expect(parse('store', '-k', 'k', '--value', value).value).toBe(value);
    expect(parse('edit', '-k', 'k', '--value', value).value).toBe(value);
  });

  it('keeps keys, namespaces, tags and queries as typed', () => {
    expect(parse('store', '-k', '1.0', '-n', '2', '--tags', '3', '--value', 'v')).toMatchObject({
      key: '1.0',
      namespace: '2',
      tags: '3',
    });
    expect(parse('retrieve', '-k', '1.0').key).toBe('1.0');
    expect(parse('delete', '-k', '1.0').key).toBe('1.0');
    expect(parse('search', '-q', '1.50').query).toBe('1.50');
  });

  it('still reads numeric options as numbers', () => {
    expect(parse('store', '-k', 'k', '--value', 'v', '--ttl', '60').ttl).toBe(60);
  });

  it('asks for a value when --value has none', async () => {
    const error = vi.spyOn(output, 'printError').mockImplementation(() => {});
    const result = await storeCommand.action?.({
      args: [],
      flags: { _: [], key: 'k', value: true },
      cwd: process.cwd(),
      interactive: false,
    } as unknown as CommandContext);

    expect(result).toMatchObject({ success: false, exitCode: 1 });
    expect(error).toHaveBeenCalledWith('Value is required. Use --value');
  });
});

describe('an error that has a code but no exit code', () => {
  it('exits 1', () => {
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    vi.spyOn(output, 'printError').mockImplementation(() => {});

    handleCliError(Object.assign(new TypeError('boom'), { code: 'ERR_INVALID_ARG_TYPE' }), output);

    expect(exit).toHaveBeenCalledWith(1);
  });
});
