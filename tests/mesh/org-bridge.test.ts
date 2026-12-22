import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { meshCall } from '../../packages/@monomind/cli/src/mesh/client.js';
import { MeshHub } from '../../packages/@monomind/cli/src/mesh/hub.js';
import {
  OrgMeshBridge,
  parseMeshReplyAddr,
  setOrgMeshBridge,
} from '../../packages/@monomind/cli/src/mesh/org-bridge.js';
import type { MeshMessage } from '../../packages/@monomind/cli/src/mesh/protocol.js';
import { OrgBus } from '../../packages/@monomind/cli/src/orgrt/bus.js';
import { deliver } from '../../packages/@monomind/cli/src/orgrt/cross-org-deliver.js';
import type { OrgDaemon } from '../../packages/@monomind/cli/src/orgrt/daemon.js';
import type { RunningOrg } from '../../packages/@monomind/cli/src/orgrt/daemon-types.js';
import { Mailbox } from '../../packages/@monomind/cli/src/orgrt/mailbox.js';
import { OrgDefSchema } from '../../packages/@monomind/cli/src/orgrt/types.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function setupHubAndDaemon() {
  const meshDir = mkdtempSync(join(tmpdir(), 'mesh-orgbridge-'));
  const root = mkdtempSync(join(tmpdir(), 'org-orgbridge-'));
  cleanups.push(() => rmSync(meshDir, { recursive: true, force: true }));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));

  const hub = await MeshHub.start({ dir: meshDir, host: 'h', isAlive: () => true });
  cleanups.push(() => hub.stop());

  const def = OrgDefSchema.parse({ name: 'release', roles: [{ id: 'lead' }] });
  const bus = new OrgBus('release', 'run-1', root);
  const mailbox = new Mailbox();
  const running = {
    def,
    run: 'run-1',
    bus,
    agents: new Map([
      [
        'lead',
        {
          mailbox,
          status: 'running',
          metrics: { costUsd: null },
        },
      ],
    ]),
    roleSlots: new Map(),
    bossRoleId: 'lead',
    glossary: [],
    respawning: new Set(),
  } as unknown as RunningOrg;

  const daemon = {
    root,
    orgs: new Map([['release', running]]),
    stopping: new Map(),
    spawning: new Map(),
    opts: {},
    hasOrgDef: () => false,
    recordDecision: vi.fn(),
    deliver(fromOrg: string, fromRole: string, to: string, subject: string, body: string) {
      return deliver(this as unknown as OrgDaemon, fromOrg, fromRole, to, subject, body);
    },
  } as unknown as OrgDaemon;

  const call = (req: Record<string, unknown>) => meshCall(req, { dir: meshDir });
  const bridge = new OrgMeshBridge(daemon, { call, pollIntervalMs: 60_000 });
  setOrgMeshBridge(daemon, bridge);
  cleanups.push(() => bridge.stop());

  await bridge.attachOrg('release', root);
  return { meshDir, root, daemon, running, mailbox, bridge, call };
}

describe('parseMeshReplyAddr', () => {
  it('parses mesh:<target> and mesh:<target>#<seq>', () => {
    expect(parseMeshReplyAddr('mesh:alice')).toEqual({ target: 'alice' });
    expect(parseMeshReplyAddr('mesh:h/p1/sa#42')).toEqual({ target: 'h/p1/sa', replyTo: 42 });
    expect(parseMeshReplyAddr('release:lead')).toBeNull();
    expect(parseMeshReplyAddr('mesh:')).toBeNull();
    expect(parseMeshReplyAddr('mesh:bad target')).toBeNull();
  });
});

describe('OrgMeshBridge (mesh <-> OrgDaemon)', () => {
  it('delivers org:<name>/<role> mesh messages into OrgDaemon.deliver() and routes replies back to mesh', async () => {
    const { meshDir, daemon, mailbox, bridge } = await setupHubAndDaemon();

    // Interactive session joins mesh
    const session = await meshCall(
      {
        op: 'hello',
        id: 'h-session',
        tier: 'session',
        runtime: 'claude-code',
        pid: 4242,
        project: 'p1',
        projectPath: '/w/p1',
        sessionId: 's-interactive',
        alias: 'alice',
      },
      { dir: meshDir },
    );
    expect(session.ok).toBe(true);

    // Interactive session sends ask to org:release/lead
    const sent = await meshCall(
      {
        op: 'send',
        id: 's-ask',
        addr: session.addr,
        key: session.key,
        to: 'org:release/lead',
        kind: 'ask',
        body: 'Is v2.34 ready to tag?',
      },
      { dir: meshDir },
    );
    expect(sent.ok).toBe(true);

    // Bridge drains and delivers into OrgDaemon.deliver() -> lead's mailbox
    const count = await bridge.drainOrg('release');
    expect(count).toBe(1);

    const queued = mailbox.serialize().queue;
    expect(queued).toHaveLength(1);
    expect(queued[0]).toContain('[message from mesh:alice]');
    expect(queued[0]).toContain('Is v2.34 ready to tag?');
    expect(queued[0]).toContain('mesh:alice');

    // Org role replies via OrgDaemon.deliver(to: "mesh:alice")
    const receipt = await daemon.deliver(
      'release',
      'lead',
      'mesh:alice',
      're: v2.34',
      'Yes, all checks are green.',
    );
    expect(receipt).toMatch(/^delivered to mesh:alice \(seq \d+\)$/);

    // Interactive session receives the reply on its mesh inbox with replyTo linked!
    const inbox = await meshCall(
      { op: 'inbox', id: 'i-session', addr: session.addr, key: session.key },
      { dir: meshDir },
    );
    expect(inbox.ok).toBe(true);
    const msgs = inbox.messages as MeshMessage[];
    expect(msgs).toHaveLength(1);
    expect(msgs[0]).toMatchObject({
      kind: 'reply',
      replyTo: sent.seq,
    });
    expect(msgs[0].body).toContain('[release/lead]');
    expect(msgs[0].body).toContain('Yes, all checks are green.');
  });

  it('returns an error when replying to mesh with no attached bridge', async () => {
    const root = mkdtempSync(join(tmpdir(), 'org-nobridge-'));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const daemon = {
      root,
      orgs: new Map(),
      stopping: new Map(),
      spawning: new Map(),
      opts: {},
    } as unknown as OrgDaemon;

    const res = await deliver(daemon, 'release', 'lead', 'mesh:alice', 'hi', 'hello');
    expect(res).toContain('ERROR');
  });
});
