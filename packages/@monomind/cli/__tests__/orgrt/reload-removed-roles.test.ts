/**
 * `org reload` with a definition that drops a role listed it in removedRoles
 * but left it in pendingRoles (and orgBudgetPendingRoles / deferredSpawns), so
 * the next message or task to it spawned it anyway — against reloadOrgDef's
 * own contract that a removed role "won't be re-spawned".
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { OrgDaemon } from '../../src/orgrt/daemon.js';
import { mkdtempSync } from '../../src/__tests__/tmp-track.js';

function writeOrg(root: string, roles: string[]): void {
  mkdirSync(join(root, '.monomind/orgs'), { recursive: true });
  writeFileSync(
    join(root, '.monomind/orgs/o.json'),
    JSON.stringify({
      name: 'o',
      goal: 'g',
      run_config: { idle_minutes: 0 },
      roles: roles.map((id) => ({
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

let daemon: OrgDaemon | undefined;
afterEach(async () => {
  await daemon?.stopAll();
  daemon = undefined;
});

describe('org reload — removed roles are not lazily spawned', () => {
  it('a lazy role the reload removes never spawns on a later message', async () => {
    const root = mkdtempSync(join(tmpdir(), 'reload-removed-'));
    writeOrg(root, ['boss', 'x']);
    daemon = new OrgDaemon(root, { queryFn: okQuery as any, forward: false, stopWaitMs: 200 });
    const running = await daemon.startOrg('o');
    expect(running.pendingRoles?.has('x')).toBe(true);

    writeOrg(root, ['boss']);
    expect(daemon.reloadOrgDef('o').removedRoles).toEqual(['x']);
    expect(running.pendingRoles?.has('x')).toBe(false);

    await daemon.deliver('o', 'boss', 'x', 'hi', 'are you there');
    expect(running.agents.has('x')).toBe(false);
  });

  it('cancels a deferred spawn and drops a budget-held role of a removed id', async () => {
    const root = mkdtempSync(join(tmpdir(), 'reload-removed-'));
    writeOrg(root, ['boss', 'x', 'y']);
    daemon = new OrgDaemon(root, { queryFn: okQuery as any, forward: false, stopWaitMs: 200 });
    const running = await daemon.startOrg('o');
    const x = running.pendingRoles!.get('x')!;
    const y = running.pendingRoles!.get('y')!;
    running.pendingRoles!.delete('x');
    running.pendingRoles!.delete('y');
    (running.deferredSpawns ??= new Map()).set('x', {
      role: x,
      gate: 'concurrency',
      noted: new Set(),
    });
    (running.orgBudgetPendingRoles ??= new Map()).set('y', y);

    writeOrg(root, ['boss']);
    daemon.reloadOrgDef('o');
    expect(running.deferredSpawns?.has('x')).toBe(false);
    expect(running.orgBudgetPendingRoles?.has('y')).toBe(false);
  });
});
