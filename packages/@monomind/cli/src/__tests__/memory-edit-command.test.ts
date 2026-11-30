// `memory edit` changes the value of an entry that exists. It used to drop the
// tags and the expiry (a temporary entry became permanent) and to create a new
// entry for a mistyped key while saying "Updated".

import { afterAll, describe, expect, it } from 'vitest';
import { editCommand } from '../commands/memory-list.js';
import { bridgeGetEntry, bridgeStoreEntry, shutdownBridge } from '../memory/memory-bridge.js';
import type { CommandContext, CommandResult } from '../types.js';

const PRIOR_NO_EMBEDDINGS = process.env.MONOMIND_NO_LOCAL_EMBEDDINGS;
process.env.MONOMIND_NO_LOCAL_EMBEDDINGS = '1';

const NS = `edit-command-${process.pid}`;

afterAll(async () => {
  await shutdownBridge();
  if (PRIOR_NO_EMBEDDINGS === undefined) delete process.env.MONOMIND_NO_LOCAL_EMBEDDINGS;
  else process.env.MONOMIND_NO_LOCAL_EMBEDDINGS = PRIOR_NO_EMBEDDINGS;
});

const edit = async (key: string, value: string): Promise<CommandResult> =>
  (await editCommand.action?.({
    args: [],
    flags: { _: [], key, namespace: NS, value },
    cwd: process.cwd(),
    interactive: false,
  } as unknown as CommandContext)) as CommandResult;
const read = async (key: string) => (await bridgeGetEntry({ key, namespace: NS }))?.entry;

describe('memory edit', () => {
  it('changes the value and keeps the tags and the expiry', async () => {
    await bridgeStoreEntry({ key: 'temp', value: 'old', namespace: NS, tags: ['a'], ttl: 3600 });
    const before = await read('temp');

    expect((await edit('temp', 'new')).success).toBe(true);

    expect(await read('temp')).toMatchObject({
      content: 'new',
      tags: ['a'],
      expiresAt: before?.expiresAt,
    });
    expect(before?.expiresAt).toBeGreaterThan(Date.now());
  });

  it('refuses a key that does not exist and creates nothing', async () => {
    const result = await edit('tpyo', 'new');

    expect(result).toMatchObject({ success: false, exitCode: 1 });
    expect(await read('tpyo')).toBeUndefined();
  });

  it('does not bring an expired entry back', async () => {
    await bridgeStoreEntry({ key: 'gone', value: 'old', namespace: NS, ttl: -1 });

    expect(await edit('gone', 'new')).toMatchObject({ success: false, exitCode: 1 });
    expect((await read('gone'))?.content).toBe('old');
  });
});
