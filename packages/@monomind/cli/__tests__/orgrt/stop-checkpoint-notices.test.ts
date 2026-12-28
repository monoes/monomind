import { describe, expect, it } from 'vitest';
import { captureCheckpoint } from '../../src/orgrt/checkpoint.js';
import { batchOrder } from '../../src/orgrt/dag-dispatch.js';
import { Mailbox } from '../../src/orgrt/mailbox.js';

/** The boss's queue in a stop checkpoint taken after task-1 has closed. */
function savedQueue(entry: string): string[] {
  const mailbox = new Mailbox();
  mailbox.push(entry);
  mailbox.holdDrain();
  const org = {
    run: 'r',
    def: { roles: [{ id: 'boss' }] },
    agents: new Map([
      [
        'boss',
        {
          mailbox,
          policy: { usage: 0, tokenUsage: {} },
          metrics: { costUsd: 0 },
          status: 'running',
        },
      ],
    ]),
    taskDag: { all: () => [{ id: 'task-1', status: 'failed' }], toJSON: () => [] },
  } as unknown as Parameters<typeof captureCheckpoint>[0];
  return captureCheckpoint(org, 'stopped').roleState.boss.mailboxQueue;
}

describe('notices queued when an org stops', () => {
  it.each(['', ' [loadout:review]'])('keeps the escalation of a closed task (tag suffix "%s")', (loadout) => {
    const notice = `[task:task-1]${loadout} ESCALATED — "worker" failed the gate`;
    expect(savedQueue(notice)).toEqual([notice]);
  });

  it.each([
    '[budget] org at 90% of its token budget',
    '[deferred spawn] no slot, so task-2 waits',
    '[watch] Role "dev" is being restarted by the runtime: no action needed.',
    '[watchdog] No activity in org "demo" for 10 minute(s).',
    '[approval] push: APPROVED — go on',
    '[delivery-integrity blocker] a long message (m1) for you could not be delivered',
  ])('keeps a notice batched behind the assignment of a closed task: %s', (notice) => {
    const entry = batchOrder([notice, '[task:task-1] [loadout:x] write patch\n\nwith details']).join('\n\n');
    expect(savedQueue(entry)).toEqual([notice]);
  });
});
