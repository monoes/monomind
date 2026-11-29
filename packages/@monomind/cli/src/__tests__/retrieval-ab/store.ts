/**
 * A fresh project and global brain under the run's directory. Like the gate's
 * `withStore`, but nothing is removed afterwards.
 */

import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { shutdownBridge } from '../../memory/memory-bridge.js';
import { projectDataDir } from '../../memory/memory-bridge-paths.js';
import type { GateStore } from '../retrieval-gate/store.js';
import { subDir } from './env.js';

export interface AbStore extends GateStore {
  /** Where the project's database is. */
  dataDir: string;
}

export async function openStore(label: string): Promise<AbStore> {
  const base = realpathSync(mkdtempSync(join(subDir('stores'), `${label}-`)));
  const root = join(base, 'project');
  mkdirSync(join(root, '.monomind'), { recursive: true });
  for (const key of [
    'MONOMIND_NO_LOCAL_EMBEDDINGS',
    'MONOMIND_CWD',
    'MONOMIND_PROJECT_ROOT',
    'CLAUDE_PROJECT_DIR',
  ])
    delete process.env[key];
  process.env.MONOMIND_GLOBAL_BRAIN_DIR = join(base, 'global-brain');
  // Rerankers are measured on their own (rerank.ab.ts).
  process.env.MONOMIND_RERANKER = '0';
  await shutdownBridge();
  process.chdir(root);
  return { root, dataDir: projectDataDir() };
}
