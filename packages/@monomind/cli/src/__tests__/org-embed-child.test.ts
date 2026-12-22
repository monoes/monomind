/**
 * #897: an org run never loads ONNX in the daemon, still stores vectors (from a
 * child process), survives that child crashing, reports a paraphrased rule as a
 * near match, and says how `org_recall` searched.
 *
 * The child is a fake speaking the real protocol; the store is real.
 */

import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const parent = vi.hoisted(() => ({ loadedTransformers: false }));

vi.mock('../utils/transformers-loader.js', async (orig) => ({
  ...(await orig<typeof import('../utils/transformers-loader.js')>()),
  loadTransformers: async () => {
    parent.loadedTransformers = true;
    throw new Error('the daemon must not load transformers');
  },
}));

import { childEmbedder, setEmbedChildArgv } from '../memory/embed-child-client.js';
import { disableLocalModels, shutdownBridge } from '../memory/memory-bridge.js';
import { getBackend } from '../memory/memory-bridge-backend.js';
import { OrgDaemon } from '../orgrt/daemon.js';
import {
  learnOrgKnowledge,
  orgMemoryDbPath,
  recallOrgMemory,
  rememberOrgMemory,
} from '../orgrt/org-memory.js';
import type { OrgDef } from '../orgrt/types.js';

const FAKE_CHILD = fileURLToPath(new URL('./fixtures/fake-embed-child.mjs', import.meta.url));
const DEF = { goal: 'ship it', run_config: {} } as unknown as OrgDef;
const ORIGINAL_CWD = process.cwd();
const ENV = ['MONOMIND_NO_LOCAL_EMBEDDINGS', 'MONOMIND_CWD'] as const;
const saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
let root = '';
let daemon: OrgDaemon;

const echoQuery = ({ prompt }: any) =>
  (async function* () {
    for await (const m of prompt) {
      yield {
        type: 'assistant',
        message: { content: [{ type: 'text', text: `echo: ${m.message.content}` }] },
      };
      yield { type: 'result', subtype: 'success', usage: { input_tokens: 1, output_tokens: 1 } };
    }
  })();

beforeAll(() => {
  root = mkdtempSync(join(realpathSync(tmpdir()), 'mm-orgembed-'));
  mkdirSync(join(root, '.monomind', 'orgs'), { recursive: true });
  writeFileSync(
    join(root, '.monomind', 'orgs', 'alpha.json'),
    JSON.stringify({
      name: 'alpha',
      goal: 'publish the pricing report',
      roles: [{ id: 'boss', title: 'Boss', type: 'boss', reports_to: null }],
    }),
  );
  for (const k of ENV) delete process.env[k];
  process.chdir(root);
  // What `org run` / `org serve` do first.
  disableLocalModels();
  setEmbedChildArgv([FAKE_CHILD]);
  daemon = new OrgDaemon(root, { queryFn: echoQuery as any, forward: false });
});

afterAll(async () => {
  await shutdownBridge();
  setEmbedChildArgv(null);
  process.chdir(ORIGINAL_CWD);
  for (const k of ENV) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  rmSync(root, { recursive: true, force: true });
});

async function entries(
  namespace: string,
): Promise<Array<{ content: string; embedding?: unknown }>> {
  const backend = await getBackend(orgMemoryDbPath(root));
  return backend.query({ type: 'exact', namespace, limit: 100 });
}

describe('org memory is embedded without ONNX in the daemon', () => {
  it('leaves a vector on what a run stores', async () => {
    const run = await daemon.startOrg('alpha');
    run.bus.emit({
      type: 'status',
      from: 'boss',
      reason: 'org-complete',
      msg: 'run outcome: achieved',
      data: { outcome: 'achieved', summary: 'published the pricing report' },
    });
    await daemon.stopOrg('alpha');

    const stored = await entries('org:alpha');
    expect(stored).toHaveLength(1);
    expect(stored[0].embedding).toBeDefined();
    expect(parent.loadedTransformers).toBe(false);
  }, 120_000);

  it('keeps a paraphrased rule and reports it as a near match', async () => {
    const first = await learnOrgKnowledge(daemon, 'alpha', 'r1', {
      rules: [{ rule: 'Run the smoke suite before every release goes out' }],
    });
    expect(first).toContain('rules: 1 accepted, 0 already known');
    const second = await learnOrgKnowledge(daemon, 'alpha', 'r2', {
      rules: [{ rule: 'Prior to shipping, always execute our quick checks' }],
    });
    expect(second).toContain('rules: 1 accepted, 0 already known');
    expect(second).toContain(
      '"Prior to shipping, always execute our quick checks" ~ "Run the smoke suite before every release goes out"',
    );
  });

  it('says how org_recall searched', async () => {
    const res = await recallOrgMemory(daemon, 'alpha', DEF, 'pricing report');
    expect(res.method).toBe('semantic');
    expect(res.text).toContain('Org memory search method: semantic');
  });

  it('survives the child crashing: the memory is stored, later ones embed again', async () => {
    const remember = (content: string) =>
      rememberOrgMemory(root, 'alpha', DEF, 'boss', content, 'agent', 'r3');
    expect(await remember('CRASH on this refund note')).toBe('Remembered (agent scope).');
    expect(await remember('Refund requests go to support')).toBe('Remembered (agent scope).');

    const stored = await entries('agent:org:alpha:boss');
    const vectorOf = (text: string) => stored.find((e) => e.content.includes(text))?.embedding;
    expect(vectorOf('CRASH')).toBeUndefined();
    expect(vectorOf('support')).toBeDefined();
    expect(parent.loadedTransformers).toBe(false);
  });

  it('falls back to keywords, and says so, while the child cannot start', async () => {
    setEmbedChildArgv(['-e', 'process.exit(1)']);
    try {
      const res = await recallOrgMemory(daemon, 'alpha', DEF, 'pricing report');
      expect(res.method).toBe('keyword-fallback');
      expect(res.text).toContain('keyword-fallback (embedding generation failed)');
      expect(res.hits).toBeGreaterThan(0);
    } finally {
      setEmbedChildArgv([FAKE_CHILD]);
    }
  });

  it('the real child answers or refuses, and never hangs the caller', async () => {
    setEmbedChildArgv(null);
    try {
      // Without the model on this machine it refuses; with it, 768 numbers.
      const outcome = await childEmbedder('hello').then(
        (v) => `vector:${v.length}`,
        (e: Error) => e.message,
      );
      expect(outcome).toMatch(/^(vector:384|embedding child: .+)$/);
    } finally {
      setEmbedChildArgv([FAKE_CHILD]);
    }
  }, 120_000);
});
