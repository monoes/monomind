import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { meshCall } from '../../packages/@monomind/cli/src/mesh/client.js';
import { MeshHub } from '../../packages/@monomind/cli/src/mesh/hub.js';
import {
  formatOrgMeshAddr,
  type MeshMessage,
  parseOrgMeshAddr,
} from '../../packages/@monomind/cli/src/mesh/protocol.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function startHub() {
  const dir = mkdtempSync(join(tmpdir(), 'mesh-ext-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const hub = await MeshHub.start({ dir, host: 'h', isAlive: () => true });
  cleanups.push(() => hub.stop());
  return dir;
}

const hello = (sessionId: string, alias: string, extra: Record<string, unknown> = {}) => ({
  op: 'hello',
  id: `h-${sessionId}`,
  tier: 'session',
  runtime: 'claude-code',
  pid: 4242,
  project: 'p1',
  projectPath: '/w/p1',
  sessionId,
  alias,
  ...extra,
});

describe('org:<name>/<role> mesh addressing', () => {
  it('parses and formats valid org:<name>/<role> addresses', () => {
    expect(parseOrgMeshAddr('org:release/lead')).toEqual({ org: 'release', role: 'lead' });
    expect(parseOrgMeshAddr('org:my-org_1/qa.bot')).toEqual({ org: 'my-org_1', role: 'qa.bot' });
    expect(formatOrgMeshAddr('release', 'lead')).toBe('org:release/lead');
    expect(parseOrgMeshAddr('lead')).toBeNull();
    expect(parseOrgMeshAddr('org:onlyorg')).toBeNull();
    expect(parseOrgMeshAddr('org:a/b/c')).toBeNull();
    expect(parseOrgMeshAddr('org:bad name/role')).toBeNull();
  });

  it('routes org:<name>/<role> to the registered org bridge and preserves toTarget', async () => {
    const dir = await startHub();
    const user = await meshCall(hello('s-user', 'alice'), { dir });
    const bridge = await meshCall(
      hello('s-bridge', 'org-release', { tier: 'org-role', tags: ['org:release'] }),
      { dir },
    );

    const sent = await meshCall(
      {
        op: 'send',
        id: 's1',
        addr: user.addr,
        key: user.key,
        to: 'org:release/lead',
        kind: 'ask',
        body: 'ship status?',
      },
      { dir },
    );
    expect(sent.ok).toBe(true);
    expect(sent.to).toBe(bridge.addr);

    const inbox = await meshCall(
      { op: 'inbox', id: 'i1', addr: bridge.addr, key: bridge.key },
      { dir },
    );
    expect(inbox.ok).toBe(true);
    const msgs = inbox.messages as MeshMessage[];
    expect(msgs).toHaveLength(1);
    expect(msgs[0]).toMatchObject({
      from: user.addr,
      fromAlias: 'alice',
      kind: 'ask',
      body: 'ship status?',
      toTarget: 'org:release/lead',
    });
  });

  it('returns unknown_recipient when no org bridge is registered for org:<name>', async () => {
    const dir = await startHub();
    const user = await meshCall(hello('s-user', 'alice'), { dir });
    const sent = await meshCall(
      {
        op: 'send',
        id: 's1',
        addr: user.addr,
        key: user.key,
        to: 'org:ghost/lead',
        kind: 'ask',
        body: 'hello?',
      },
      { dir },
    );
    expect(sent).toMatchObject({ ok: false, error: 'unknown_recipient' });
  });
});

describe('inbox kind filter and thread hop tracking', () => {
  it('filters inbox by kind without consuming other message kinds', async () => {
    const dir = await startHub();
    const a = await meshCall(hello('sa', 'alpha'), { dir });
    const b = await meshCall(hello('sb', 'beta'), { dir });

    await meshCall(
      { op: 'send', id: 's1', addr: a.addr, key: a.key, to: 'beta', kind: 'say', body: 'fyi 1' },
      { dir },
    );
    await meshCall(
      { op: 'send', id: 's2', addr: a.addr, key: a.key, to: 'beta', kind: 'ask', body: 'urgent?' },
      { dir },
    );
    await meshCall(
      { op: 'send', id: 's3', addr: a.addr, key: a.key, to: 'beta', kind: 'say', body: 'fyi 2' },
      { dir },
    );

    // Peek only ask messages
    const peekAsk = await meshCall(
      { op: 'inbox', id: 'i1', addr: b.addr, key: b.key, kind: 'ask', peek: true },
      { dir },
    );
    const askMsgs = peekAsk.messages as MeshMessage[];
    expect(askMsgs).toHaveLength(1);
    expect(askMsgs[0].body).toBe('urgent?');

    // Consume only ask messages
    const takeAsk = await meshCall(
      {
        op: 'inbox',
        id: 'i2',
        addr: b.addr,
        key: b.key,
        kind: 'ask',
        limit: 1,
        upTo: askMsgs[0].seq,
      },
      { dir },
    );
    expect((takeAsk.messages as MeshMessage[]).map((m) => m.body)).toEqual(['urgent?']);

    // The two `say` messages are still unread!
    const rest = await meshCall({ op: 'inbox', id: 'i3', addr: b.addr, key: b.key }, { dir });
    expect((rest.messages as MeshMessage[]).map((m) => m.body)).toEqual(['fyi 1', 'fyi 2']);
  });

  it('tracks threadId and hopCount across replyTo chains', async () => {
    const dir = await startHub();
    const a = await meshCall(hello('sa', 'alpha'), { dir });
    const b = await meshCall(hello('sb', 'beta'), { dir });

    const m1 = await meshCall(
      { op: 'send', id: 's1', addr: a.addr, key: a.key, to: 'beta', kind: 'ask', body: 'q1' },
      { dir },
    );
    const m2 = await meshCall(
      {
        op: 'send',
        id: 's2',
        addr: b.addr,
        key: b.key,
        to: 'alpha',
        kind: 'ask',
        body: 'q2',
        replyTo: m1.seq,
      },
      { dir },
    );
    await meshCall(
      {
        op: 'send',
        id: 's3',
        addr: a.addr,
        key: a.key,
        to: 'beta',
        kind: 'ask',
        body: 'q3',
        replyTo: m2.seq,
      },
      { dir },
    );

    const bInbox = await meshCall({ op: 'inbox', id: 'ib', addr: b.addr, key: b.key }, { dir });
    const bMsgs = bInbox.messages as MeshMessage[];
    expect(bMsgs[0]).toMatchObject({ body: 'q1', threadId: m1.seq, hopCount: 0 });
    expect(bMsgs[1]).toMatchObject({ body: 'q3', threadId: m1.seq, hopCount: 2 });

    const aInbox = await meshCall({ op: 'inbox', id: 'ia', addr: a.addr, key: a.key }, { dir });
    const aMsgs = aInbox.messages as MeshMessage[];
    expect(aMsgs[0]).toMatchObject({ body: 'q2', threadId: m1.seq, hopCount: 1 });
  });
});
