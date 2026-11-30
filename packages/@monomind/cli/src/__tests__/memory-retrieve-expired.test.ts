// An expired entry is gone for `memory search` and `memory list`; `memory
// retrieve` returned it all the same.

import { afterAll, describe, expect, it } from 'vitest';
import { retrieveCommand } from '../commands/memory-crud.js';
import { bridgeStoreEntry, shutdownBridge } from '../memory/memory-bridge.js';
import { getEntry } from '../memory/memory-initializer.js';
import type { CommandContext, CommandResult } from '../types.js';

const PRIOR_NO_EMBEDDINGS = process.env.MONOMIND_NO_LOCAL_EMBEDDINGS;
process.env.MONOMIND_NO_LOCAL_EMBEDDINGS = '1';

const NS = `retrieve-expired-${process.pid}`;

afterAll(async () => {
  await shutdownBridge();
  if (PRIOR_NO_EMBEDDINGS === undefined) delete process.env.MONOMIND_NO_LOCAL_EMBEDDINGS;
  else process.env.MONOMIND_NO_LOCAL_EMBEDDINGS = PRIOR_NO_EMBEDDINGS;
});

const retrieve = async (key: string): Promise<CommandResult> =>
  (await retrieveCommand.action?.({
    args: [],
    flags: { _: [], key, namespace: NS },
    cwd: process.cwd(),
    interactive: false,
  } as unknown as CommandContext)) as CommandResult;

describe('memory retrieve of an expiring entry', () => {
  it('does not return an expired entry', async () => {
    await bridgeStoreEntry({ key: 'gone', value: 'old', namespace: NS, ttl: -1 });

    expect(await retrieve('gone')).toMatchObject({
      success: false,
      exitCode: 1,
      data: { key: 'gone', found: false },
    });
    expect(await getEntry({ key: 'gone', namespace: NS })).toMatchObject({
      found: false,
      expired: true,
    });
  });

  it('returns an entry that has not expired yet', async () => {
    await bridgeStoreEntry({ key: 'live', value: 'here', namespace: NS, ttl: 3600 });

    expect(await retrieve('live')).toMatchObject({ success: true, data: { content: 'here' } });
  });
});
