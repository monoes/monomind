/**
 * The inbox drain at org start emptied the inbox although every sender had
 * already been told "queued": a message whose role is gone from the
 * definition, whose lazy spawn was refused (org-wide budget closed), or whose
 * mailbox was closed was dropped without a trace. It now goes back into the
 * inbox (or, for an unknown role, is named in an audit event).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { OrgDaemon, type RunningOrg } from '../../src/orgrt/daemon.js';
import { peekInbox, queueMessage } from '../../src/orgrt/inbox.js';
import { startInboxAndDrain } from '../../src/orgrt/org-start-steps.js';
import { mkdtempSync } from '../../src/__tests__/tmp-track.js';

function writeOrg(root: string): void {
  mkdirSync(join(root, '.monomind/orgs'), { recursive: true });
  writeFileSync(
    join(root, '.monomind/orgs/o.json'),
    JSON.stringify({
      name: 'o',
      goal: 'g',
      run_config: { idle_minutes: 0 },
      roles: ['boss', 'x'].map((id) => ({
        id,
        title: id,
        type: id === 'boss' ? 'boss' : 'specialist',
        reports_to: id === 'boss' ? null : 'boss',
      })),
    }),
  );
}

const okQuery = ({ prompt }: any) =>
  (async function* () {
    for await (const _m of prompt) {
      yield { type: 'assistant', message: { content: [{ type: 'text', text: 'ok' }] } };
      yield { type: 'result', subtype: 'success', session_id: 's', usage: {}, total_cost_usd: 0 };
    }
  })();

const msg = (toRole: string, subject: string) => ({
  fromQualified: 'other:sender',
  toRole,
  subject,
  body: 'b',
  ts: Date.now(),
});
const events = (running: RunningOrg, reason: string) =>
  running.busEvents().filter((e) => e.reason === reason);

let daemon: OrgDaemon | undefined;
let root: string;
afterEach(async () => {
  await daemon?.stopAll();
  daemon = undefined;
});

async function start(): Promise<RunningOrg> {
  root = mkdtempSync(join(tmpdir(), 'inbox-start-drain-'));
  writeOrg(root);
  daemon = new OrgDaemon(root, { queryFn: okQuery as any, forward: false, stopWaitMs: 200 });
  return daemon.startOrg('o');
}

describe('inbox drain at org start', () => {
  it('names a message for a role no longer in the definition in an audit event', async () => {
    root = mkdtempSync(join(tmpdir(), 'inbox-start-drain-'));
    writeOrg(root);
    queueMessage(root, 'o', msg('ghost', 'for-ghost'));
    daemon = new OrgDaemon(root, { queryFn: okQuery as any, forward: false, stopWaitMs: 200 });
    const running = await daemon.startOrg('o');
    const dropped = events(running, 'inbox-message-dropped');
    expect(dropped).toHaveLength(1);
    expect(dropped[0].msg).toMatch(/ghost/);
  });

  it('keeps a message whose lazy spawn the closed org budget refused', async () => {
    const running = await start();
    running.orgBudgetClosed = true;
    queueMessage(root, 'o', msg('x', 'for-x'));
    await startInboxAndDrain(daemon!, 'o', running);
    expect(running.agents.has('x')).toBe(false);
    expect(peekInbox(root, 'o').map((m) => m.subject)).toEqual(['for-x']);
    expect(events(running, 'inbox-message-requeued')).toHaveLength(1);
  });

  it('keeps a message whose target mailbox is closed', async () => {
    const running = await start();
    running.agents.get('boss')!.mailbox.close();
    queueMessage(root, 'o', msg('boss', 'for-boss'));
    await startInboxAndDrain(daemon!, 'o', running);
    expect(peekInbox(root, 'o').map((m) => m.subject)).toEqual(['for-boss']);
    expect(events(running, 'inbox-message-requeued')).toHaveLength(1);
  });
});
