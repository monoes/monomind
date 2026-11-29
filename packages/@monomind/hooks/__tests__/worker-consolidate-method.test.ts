/**
 * Consolidation worker — the text it concatenates into entity descriptions is
 * ingested under its own method, never as `asserted` (#905), and it stores no
 * placeholder "cluster" entries (#909).
 */
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createConsolidateWorker } from '../src/workers/worker-consolidate.js';

const calls = globalThis as unknown as {
  __kgIngests?: Record<string, unknown>[];
  __stores?: Record<string, unknown>[];
};
let projectRoot: string;

/** Stand-ins for the CLI modules the worker resolves under projectRoot. */
const BRIDGE = `
export const bridgeSearchEntries = async () => ({
  results: [1, 2, 3, 4, 5, 6].map((i) => ({ key: 'pattern-' + i })),
});
export const bridgeStoreEntry = async (options) => {
  (globalThis.__stores ??= []).push(options);
  return { success: true };
};
`;
const KG = `
export const kgConsolidateCandidates = async () => [
  { name: 'Billing', type: 'Service', description: 'Invoices merchants.', neighborhood: ['Billing depends_on Ledger'] },
];
export const kgIngest = async (options) => {
  (globalThis.__kgIngests ??= []).push(options);
  return { success: true };
};
`;

beforeEach(async () => {
  calls.__kgIngests = [];
  calls.__stores = [];
  projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'monomind-consolidate-'));
  const memory = path.join(projectRoot, 'packages/@monomind/cli/dist/src/memory');
  await fs.mkdir(memory, { recursive: true });
  await fs.writeFile(path.join(projectRoot, 'package.json'), '{"type":"module"}');
  await fs.writeFile(path.join(memory, 'memory-bridge.js'), BRIDGE);
  await fs.writeFile(path.join(memory, 'memory-kg.js'), KG);
});

afterEach(async () => {
  await fs.rm(projectRoot, { recursive: true, force: true });
});

describe('consolidate worker — knowledge-graph digest', () => {
  it('ingests its digest as consolidated, not as a stated fact', async () => {
    await createConsolidateWorker(projectRoot)();

    expect(calls.__kgIngests).toHaveLength(1);
    expect(calls.__kgIngests?.[0]).toMatchObject({ method: 'consolidated' });
    expect(calls.__kgIngests?.[0].originRef).toMatch(/^consolidate-worker:/);
  });
});

describe('consolidate worker — repeated runs', () => {
  it('adds no memory entries over unchanged data', async () => {
    await createConsolidateWorker(projectRoot)();
    const second = await createConsolidateWorker(projectRoot)();

    expect(calls.__stores).toEqual([]);
    expect(second.data).toMatchObject({ patternsConsolidated: 0, clustersCreated: 0 });
  });
});
