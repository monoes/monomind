// packages/@monomind/cli/src/__tests__/memory-kg-origin-refs.test.ts
// K3 regression: rollback precision depends on origin refs being unique per
// operation. A producer used to hard-code one ref for every invocation
// (`causal-edge-tool`), so every causal edge shared a single provenance bucket:
// rolling back one withdrew all of them, and there was no ref that named just
// the one you wanted gone.
//
// This exercises the real store with the refs the boundary now mints.

import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import { causalEdgeOriginRef } from '../mcp-tools/memory-tools.js';
import { bridgeGetEntry } from '../memory/memory-bridge.js';
import { KG_NODES_NS, kgIngest, kgRollback, nodeKey } from '../memory/memory-kg.js';

// The bridge's traversal guard only allows dbPaths under cwd.
const FIXTURE_DIR = mkdtempSync(join(process.cwd(), '.tmp-kg-origin-refs-'));

describe('per-operation origin refs keep rollback surgical (K3)', () => {
  afterAll(() => {
    rmSync(FIXTURE_DIR, { recursive: true, force: true });
  });

  it('rolls back one causal-edge assertion without withdrawing another', async () => {
    const assert_ = (source: string, relation: string, target: string) =>
      kgIngest({
        nodes: [{ name: source }, { name: target }],
        edges: [{ source, target, relation }],
        originRef: causalEdgeOriginRef(source, relation, target),
        dbPath: FIXTURE_DIR,
      });

    expect((await assert_('flaky-test', 'causes', 'ci-timeout')).success).toBe(true);
    expect((await assert_('stale-cache', 'causes', 'build-failure')).success).toBe(true);

    const rolled = await kgRollback({
      originRef: causalEdgeOriginRef('flaky-test', 'causes', 'ci-timeout'),
      dbPath: FIXTURE_DIR,
    });
    expect(rolled.success).toBe(true);

    const stored = async (name: string) =>
      (
        await bridgeGetEntry({
          key: nodeKey('entity', name),
          namespace: KG_NODES_NS,
          dbPath: FIXTURE_DIR,
        })
      )?.found === true;

    expect(await stored('ci-timeout')).toBe(false);
    expect(await stored('build-failure')).toBe(true);
  });
});
