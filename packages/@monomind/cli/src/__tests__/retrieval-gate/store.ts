/**
 * A throwaway project + global brain per case, and the switch between the
 * semantic and keyword paths. Nothing here touches a real store: the suite's
 * global setup already moved HOME, and every case gets its own directories.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect } from 'vitest';
import { ingestDocument } from '../../knowledge/document-pipeline.js';
import {
  bridgeSearchEntries,
  bridgeStoreEntry,
  shutdownBridge,
} from '../../memory/memory-bridge.js';
import { projectDataDir } from '../../memory/memory-bridge-paths.js';

export const REAL_MODEL = process.env.MONOMIND_RETRIEVAL_GATE_MODEL === 'real';

export interface GateStore {
  /** Project root (also the cwd while the case runs). */
  root: string;
}

export type Mode = 'semantic' | 'keyword';

const ENV_KEYS = [
  'MONOMIND_GLOBAL_BRAIN_DIR',
  'MONOMIND_NO_LOCAL_EMBEDDINGS',
  'MONOMIND_RERANKER',
  'MONOMIND_CWD',
  'MONOMIND_PROJECT_ROOT',
  'CLAUDE_PROJECT_DIR',
] as const;

export async function withStore<T>(run: (store: GateStore) => Promise<T>): Promise<T> {
  const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  const cwd = process.cwd();
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mm-gate-')));
  const root = path.join(base, 'project');
  fs.mkdirSync(path.join(root, '.monomind'), { recursive: true });
  for (const key of ENV_KEYS) delete process.env[key];
  process.env.MONOMIND_GLOBAL_BRAIN_DIR = path.join(base, 'global-brain');
  // The cross-encoder is a second model; the gate measures retrieval without it.
  process.env.MONOMIND_RERANKER = '0';
  let dataDir: string | undefined;
  try {
    process.chdir(root);
    dataDir = projectDataDir();
    await shutdownBridge();
    return await run({ root });
  } finally {
    await shutdownBridge();
    process.chdir(cwd);
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    fs.rmSync(base, { recursive: true, force: true });
    if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

/** Reload the bridge on the semantic or the keyword-only path. */
export async function useMode(mode: Mode): Promise<void> {
  await shutdownBridge();
  if (mode === 'keyword') process.env.MONOMIND_NO_LOCAL_EMBEDDINGS = '1';
  else delete process.env.MONOMIND_NO_LOCAL_EMBEDDINGS;
  await expectMode(mode);
}

/** A case that believes it is semantic while the model failed to load would
 *  "fail as expected" for the wrong reason, so the path is probed. */
async function expectMode(mode: Mode): Promise<void> {
  const text = 'retrieval gate probe sentence';
  const stored = await bridgeStoreEntry({
    key: 'probe',
    value: text,
    namespace: 'gate-probe',
    upsert: true,
  });
  expect(stored?.success, `probe store failed: ${stored?.error}`).toBe(true);
  const found = await bridgeSearchEntries({ query: text, namespace: 'gate-probe', limit: 1 });
  expect(
    found?.searchMethod === 'semantic',
    `expected the ${mode} path, got ${found?.searchMethod}. In real-model mode provision the ` +
      'weights first: `node bin/cli.js doc eval --provision-model`.',
  ).toBe(mode === 'semantic');
}

/** Write `text` to `<root>/<name>` and ingest it; every chunk must be stored. */
export async function ingestText(
  store: GateStore,
  name: string,
  text: string,
  scope = 'shared',
): Promise<string> {
  const file = path.join(store.root, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  const result = await ingestDocument(file, scope, store.root);
  expect(result.error, `ingest of ${name}`).toBeUndefined();
  expect(result.chunksIndexed, `ingest of ${name}`).toBeGreaterThan(0);
  return file;
}

/** Store one memory entry, with or without a vector. */
export async function storeEntry(
  namespace: string,
  key: string,
  value: string,
  opts: { embed?: boolean } = {},
): Promise<void> {
  const res = await bridgeStoreEntry({
    key,
    value,
    namespace,
    upsert: true,
    generateEmbeddingFlag: opts.embed !== false,
  });
  expect(res?.success, `store of ${key}: ${res?.error}`).toBe(true);
  expect(Boolean(res?.embedding), `embedding of ${key}`).toBe(opts.embed !== false);
}
