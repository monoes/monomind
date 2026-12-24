/**
 * Opt-in download of the search reranker, by `monomind download-embeddings` and
 * `monomind init --with-embeddings` only: search loads it from disk and never
 * fetches it. Same revision (`main`) and head fetch as `doc eval
 * --provision-model`; what is on disk is verified by loading and scoring it.
 */

import { join } from 'node:path';
import { missingModelFiles } from '@monoes/monograph/model-weights';
import { provisionRerankerHead } from '../knowledge/eval/model-presence.js';
import { rerankerDisabled } from '../memory/memory-bridge.js';
import {
  BRIDGE_RERANKER_MODEL,
  ETTIN_HEAD_DIRNAME,
  ETTIN_HEAD_FILES,
  loadEttinHead,
  type RerankerSource,
  rerankerModelsDir,
  resolveRerankerSource,
} from '../memory/reranker-head.js';
import {
  loadRerankerScorer,
  missingRerankerFiles,
  RERANKER_SIZE_LABEL,
} from '../memory/reranker-scorer.js';
import { isOffline, offlineErrorMessage } from '../utils/offline.mjs';
import { onnxThreadOptions } from '../utils/onnx-threads.js';
import {
  loadTransformers,
  type Transformers,
  transformersCacheDir,
} from '../utils/transformers-loader.js';
import { progressReporter, setAside } from './model-download.js';

/** `disabled`: MONOMIND_RERANKER=0, nothing was looked at. */
export type RerankerDownload = 'fetched' | 'cached' | 'disabled';

/** Why the reranker cannot score with these options, or null when it can. */
async function rerankerLoadError(
  hf: Transformers,
  source: RerankerSource,
  opts: Record<string, unknown>,
): Promise<string | null> {
  try {
    const scorer = await loadRerankerScorer(hf, source, { ...opts, ...onnxThreadOptions() });
    const score = await scorer.score('which planet is red', 'Mars is known as the red planet.');
    await scorer.dispose();
    return Number.isFinite(score) ? null : `it scored ${score}`;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

function headReadable(dir: string): boolean {
  try {
    loadEttinHead(dir);
    return true;
  } catch {
    return false;
  }
}

/**
 * Make the reranker loadable from disk, installing the runtime first when it is
 * missing. Throws when it cannot; files that were there are then kept.
 */
export async function downloadReranker(
  onProgress?: (line: string) => void,
): Promise<RerankerDownload> {
  if (rerankerDisabled()) return 'disabled';
  if (isOffline()) {
    throw new Error(offlineErrorMessage('download the search reranker'));
  }
  const hf = await loadTransformers({ retry: true });
  const cacheDir: string | null = hf.env?.cacheDir ?? transformersCacheDir();
  const modelsDir = rerankerModelsDir();
  const headDir = join(modelsDir, ETTIN_HEAD_DIRNAME);
  const encoderDir = cacheDir ? join(cacheDir, BRIDGE_RERANKER_MODEL) : null;
  // With no cache dir every file the encoder needs counts as missing.
  const encoderFiles = missingModelFiles(null, BRIDGE_RERANKER_MODEL, 'fp32');

  const aside: Array<ReturnType<typeof setAside>> = [];
  const source = resolveRerankerSource(modelsDir);
  if (source && missingRerankerFiles(cacheDir, modelsDir).length === 0) {
    const broken = await rerankerLoadError(hf, source, { local_files_only: true });
    if (!broken) return 'cached';
    // A self-exported model is the user's own: nothing here can fetch it.
    if (source.kind === 'export')
      throw new Error(`the exported reranker in ${source.dir} cannot be loaded (${broken})`);
    onProgress?.(`${BRIDGE_RERANKER_MODEL} is on disk but cannot be loaded (${broken})`);
    if (encoderDir) aside.push(setAside(encoderDir, encoderFiles));
    aside.push(setAside(headDir, [...ETTIN_HEAD_FILES]));
  } else if (!headReadable(headDir)) {
    // The head fetch skips files that exist, cut off or not.
    aside.push(setAside(headDir, [...ETTIN_HEAD_FILES]));
  }

  try {
    onProgress?.(`Fetching ${BRIDGE_RERANKER_MODEL} (search reranker, ${RERANKER_SIZE_LABEL})...`);
    await provisionRerankerHead((line) => onProgress?.(line));
    const failed = await rerankerLoadError(
      hf,
      { kind: 'head', dir: headDir },
      { revision: 'main', progress_callback: progressReporter(onProgress) },
    );
    if (failed) throw new Error(failed);
    const missing = missingRerankerFiles(cacheDir, modelsDir);
    if (missing.length)
      throw new Error(`${BRIDGE_RERANKER_MODEL} is still missing ${missing.join(', ')}`);
  } catch (e) {
    for (const a of aside) a.restore();
    throw e;
  }
  for (const a of aside) a.discard();
  return 'fetched';
}
