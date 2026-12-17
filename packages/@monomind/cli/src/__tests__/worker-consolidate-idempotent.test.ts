/**
 * Consolidation worker over the real knowledge graph (#909): running it again
 * over unchanged data adds no node, edge or claim rows, on the same day or on a
 * later one (the digest's originRef carries the date, so a later run that did
 * write would add an origin and a claim).
 *
 * The worker loads the built CLI from `<projectRoot>/packages/@monomind/cli/dist`;
 * the test points that at this repository's build and moves the store to a
 * temporary project (the suite's global setup has already moved HOME).
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createConsolidateWorker } from '@monoes/hooks';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

const CLI_ROOT = path.resolve(import.meta.dirname, '../..');
const MEMORY = path.join(CLI_ROOT, 'dist', 'src', 'memory');
const built = fs.existsSync(path.join(MEMORY, 'memory-kg.js'));

interface Bridge {
  bridgeListEntries(o: { namespace: string; limit: number }): Promise<{
    entries: { key: string; metadata: Record<string, unknown> }[];
  } | null>;
  shutdownBridge(): Promise<void>;
}
interface Kg {
  kgIngest(o: Record<string, unknown>): Promise<{ success: boolean }>;
  KG_NODES_NS: string;
  KG_EDGES_NS: string;
  KG_ORIGIN_IDX_NS: string;
  KG_ADJ_NS: string;
  KG_NAMES_NS: string;
}

// A missing build is a failure, not a skip: the test would pass for nothing.
describe('consolidate worker: repeated runs over a real graph', () => {
  let base: string;
  let root: string;
  let cwd: string;
  let kg: Kg;
  let bridge: Bridge;
  const saved: Record<string, string | undefined> = {};
  const KEYS = ['MONOMIND_PROJECT_ROOT', 'MONOMIND_CWD', 'CLAUDE_PROJECT_DIR'];

  beforeAll(async () => {
    expect(built, `build the CLI first: ${MEMORY}`).toBe(true);
    cwd = process.cwd();
    base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mm-consolidate-')));
    root = path.join(base, 'project');
    fs.mkdirSync(path.join(root, '.monomind'), { recursive: true });
    fs.mkdirSync(path.join(root, 'packages', '@monomind'), { recursive: true });
    fs.symlinkSync(CLI_ROOT, path.join(root, 'packages', '@monomind', 'cli'), 'dir');
    for (const k of KEYS) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
    process.chdir(root);
    kg = (await import(pathToFileURL(path.join(MEMORY, 'memory-kg.js')).href)) as Kg;
    bridge = (await import(pathToFileURL(path.join(MEMORY, 'memory-bridge.js')).href)) as Bridge;
    // Billing has three edges and a short description: a consolidation candidate.
    const ingested = await kg.kgIngest({
      nodes: [
        { name: 'Billing', type: 'Service', description: 'Invoices merchants.' },
        { name: 'Ledger' },
        { name: 'Mailer' },
        { name: 'Tax' },
      ],
      edges: [
        { source: 'Billing', target: 'Ledger', relation: 'depends_on' },
        { source: 'Billing', target: 'Mailer', relation: 'notifies_through' },
        { source: 'Billing', target: 'Tax', relation: 'calls' },
      ],
      originRef: 'fixture:billing',
    });
    expect(ingested.success).toBe(true);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  afterAll(async () => {
    await bridge?.shutdownBridge();
    process.chdir(cwd);
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    fs.rmSync(base, { recursive: true, force: true });
  });

  /** Row counts per namespace, and how many claims the nodes and edges hold. */
  async function rows(): Promise<Record<string, number>> {
    const out: Record<string, number> = {};
    for (const ns of [
      kg.KG_NODES_NS,
      kg.KG_EDGES_NS,
      kg.KG_ORIGIN_IDX_NS,
      kg.KG_ADJ_NS,
      kg.KG_NAMES_NS,
    ]) {
      const list = await bridge.bridgeListEntries({ namespace: ns, limit: 10_000 });
      out[ns] = list?.entries.length ?? 0;
      if (ns === kg.KG_NODES_NS || ns === kg.KG_EDGES_NS) {
        out[`${ns} claims`] = (list?.entries ?? []).reduce((n, e) => {
          const claims = e.metadata.claims;
          return n + (Array.isArray(claims) ? claims.length : 0);
        }, 0);
      }
    }
    return out;
  }

  it('adds no rows on a second run, on the same day or a later one', async () => {
    const run = createConsolidateWorker(root);

    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-01T10:00:00Z'));
    const first = await run();
    expect(first.data, 'the fixture must give the worker something to do').toMatchObject({
      kgCandidates: 1,
      kgDescriptionsExtended: 1,
    });
    const afterFirst = await rows();
    expect(afterFirst[`${kg.KG_NODES_NS} claims`]).toBeGreaterThan(0);

    vi.setSystemTime(new Date('2026-12-01T18:00:00Z'));
    await run();
    expect(await rows(), 'same day').toEqual(afterFirst);

    vi.setSystemTime(new Date('2026-12-09T10:00:00Z'));
    await run();
    expect(await rows(), 'a later day (another originRef)').toEqual(afterFirst);
  });
});
