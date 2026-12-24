/**
 * Model provisioning assert.
 *
 * WHY THIS EXISTS — a measured failure, not a hypothetical.
 *
 * The first `proven-blocked` baseline was produced on a machine whose model
 * cache was already warm. Relocating the cache and re-running showed the truth:
 * the embedding weights are NOT git-tracked (they live under
 * `node_modules/.../@huggingface/transformers/.cache`), so a genuinely clean
 * checkout has no model, and the first embedding call DOWNLOADS ~91MB.
 *
 * Worse, the harness was hiding it. The `searchMethod` probe ran BEFORE the
 * network guard was installed, so the download happened outside the guarded
 * window and the report still said "0 attempts". A check whose failure
 * condition has been quietly moved out of its own scope is not a check.
 *
 * Stop-condition clauses 3 ("clean checkout") and 4 ("no network at query
 * time") are jointly unsatisfiable if the first query fetches a model. The
 * ruling: weights are provisioned by an explicit, documented, NON-QUERY-TIME
 * step, and the eval ASSERTS their presence and fails loudly rather than ever
 * fetching them.
 *
 * @module v1/cli/knowledge/eval/model-presence
 */

import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import { activeBridgeEmbeddingSpec } from '../../memory/memory-bridge-core.js';
import { isOffline, offlineErrorMessage } from '../../utils/offline.mjs';
import { loadTransformers, modelCacheDir } from '../../utils/transformers-loader.js';

export interface ModelPresence {
  model: string;
  present: boolean;
  /** Where the weights were found, or the locations searched if absent. */
  resolvedPath: string | null;
  searched: string[];
  bytes: number;
  /** How the weights got there — the provisioning story, on the artefact. */
  provenance:
    | 'node_modules cache (populated by a prior run or an explicit warm step)'
    | 'not provisioned';
}

const WEIGHT_CANDIDATES = ['onnx/model_quantized.onnx', 'onnx/model_q8.onnx', 'onnx/model.onnx'];

/**
 * Where the weights could be. Resolution has to be thorough: the first version
 * of this only looked at `<cwd>/node_modules/@huggingface/...`, missed the real
 * pnpm-hoisted location entirely, and so reported "not provisioned" while a
 * perfectly good 89MB model sat on disk. An assert that fires for the wrong
 * reason is barely better than one that never fires.
 */
function transformersCacheDirs(searchRoots: string[]): string[] {
  const dirs: string[] = [];
  // Explicit override wins, and is the documented provisioning hook.
  if (process.env.TRANSFORMERS_CACHE) dirs.push(process.env.TRANSFORMERS_CACHE);
  if (process.env.MONOMIND_MODEL_CACHE) dirs.push(process.env.MONOMIND_MODEL_CACHE);
  // The runtime installed in ~/.monomind/deps keeps its weights here.
  dirs.push(modelCacheDir());

  for (const root of searchRoots) {
    try {
      const req = createRequire(path.join(root, 'index.js'));
      const pkg = req.resolve('@huggingface/transformers/package.json');
      dirs.push(path.join(path.dirname(pkg), '.cache'));
    } catch {
      /* not resolvable from this root */
    }
    dirs.push(path.join(root, 'node_modules', '@huggingface', 'transformers', '.cache'));
    // pnpm keeps the real package under a mangled directory name; the resolver
    // above usually finds it, but not when the caller runs from a built dist
    // whose module graph never referenced the package.
    const pnpm = path.join(root, 'node_modules', '.pnpm');
    try {
      for (const entry of fs.readdirSync(pnpm)) {
        if (entry.startsWith('@huggingface+transformers')) {
          dirs.push(
            path.join(pnpm, entry, 'node_modules', '@huggingface', 'transformers', '.cache'),
          );
        }
      }
    } catch {
      /* no pnpm store here */
    }
  }
  return [...new Set(dirs)];
}

export function checkModelPresence(
  searchRoots: string[] = [process.cwd()],
  env: NodeJS.ProcessEnv = process.env,
): ModelPresence {
  const modelId = activeBridgeEmbeddingSpec(env).id;
  const searched: string[] = [];
  for (const dir of transformersCacheDirs(searchRoots)) {
    for (const rel of WEIGHT_CANDIDATES) {
      const p = path.join(dir, modelId, rel);
      searched.push(p);
      try {
        const st = fs.statSync(p);
        if (st.isFile() && st.size > 1_000_000) {
          return {
            model: modelId,
            present: true,
            resolvedPath: p,
            searched,
            bytes: st.size,
            provenance: 'node_modules cache (populated by a prior run or an explicit warm step)',
          };
        }
      } catch {
        /* keep searching */
      }
    }
  }
  return {
    model: modelId,
    present: false,
    resolvedPath: null,
    searched,
    bytes: 0,
    provenance: 'not provisioned',
  };
}

/** Throws unless the weights are already on disk. Never fetches. */
export function assertModelProvisioned(
  searchRoots: string[] = [process.cwd()],
  env: NodeJS.ProcessEnv = process.env,
): ModelPresence {
  const p = checkModelPresence(searchRoots, env);
  if (!p.present) {
    throw new Error(
      `[doc eval] EMBEDDING MODEL NOT PROVISIONED: ${p.model} was not found on disk.\n` +
        `  The eval will not download it. A harness that silently fetches a model mid-run both\n` +
        `  violates the zero-network-at-query-time condition and makes the run non-reproducible.\n` +
        `  Provision it as an explicit, non-query-time step, then re-run.\n` +
        `  Searched:\n    ${p.searched.join('\n    ')}`,
    );
  }
  return p;
}

/**
 * The explicit, NON-QUERY-TIME provisioning step.
 *
 * This is the only place in the eval path permitted to touch the network, it
 * must be invoked deliberately (`monomind doc eval --provision-model`), and it
 * never runs as a side effect of measuring anything. That separation is the
 * whole point: it makes "clean checkout" and "zero network at query time"
 * jointly satisfiable, which they are not when the first query downloads 90MB.
 */
export async function provisionModel(
  log: (m: string) => void,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ModelPresence> {
  if (isOffline({ env })) {
    throw new Error(offlineErrorMessage('provision embedding models'));
  }
  const spec = activeBridgeEmbeddingSpec(env);
  const already = checkModelPresence([process.cwd()], env);
  if (already.present) {
    log(`already provisioned: ${(already.bytes / 1e6).toFixed(0)}MB at ${already.resolvedPath}`);
  } else {
    log(`fetching ${spec.id} — this is the provisioning step and it REQUIRES network access.`);
    log('It is deliberately separate from measurement; `doc eval` itself never fetches.');
    const t = await loadTransformers({ retry: true });
    await (t as any).pipeline('feature-extraction', spec.id, {
      revision: 'main',
      dtype: spec.dtype,
    });
    const after = checkModelPresence([process.cwd()], env);
    if (!after.present)
      throw new Error('[doc eval] provisioning ran but the weights are still not on disk.');
    log(`provisioned: ${(after.bytes / 1e6).toFixed(0)}MB at ${after.resolvedPath}`);
  }
  // Also provision the cross-encoder reranker (ettin-32m) if not already present,
  // plus its classifier head — the upstream ONNX alone cannot produce scores.
  await provisionReranker(log);
  await provisionRerankerHead(log);
  return checkModelPresence([process.cwd()], env);
}

const RERANKER_MODEL_ID = 'cross-encoder/ettin-reranker-32m-v1';

/** Check whether the reranker ONNX weights are present on disk. */
export function checkRerankerPresence(searchRoots: string[] = [process.cwd()]): ModelPresence {
  const searched: string[] = [];
  for (const dir of transformersCacheDirs(searchRoots)) {
    for (const rel of WEIGHT_CANDIDATES) {
      const p = path.join(dir, RERANKER_MODEL_ID, rel);
      searched.push(p);
      try {
        const st = fs.statSync(p);
        if (st.isFile() && st.size > 500_000) {
          return {
            model: RERANKER_MODEL_ID,
            present: true,
            resolvedPath: p,
            searched,
            bytes: st.size,
            provenance: 'node_modules cache (populated by a prior run or an explicit warm step)',
          };
        }
      } catch {
        /* keep searching */
      }
    }
  }
  return {
    model: RERANKER_MODEL_ID,
    present: false,
    resolvedPath: null,
    searched,
    bytes: 0,
    provenance: 'not provisioned',
  };
}

/** Provision the cross-encoder reranker model (ettin-32m). Same separation as
 *  the embedding model: explicit, non-query-time, never a side-effect. */
export async function provisionReranker(log: (m: string) => void): Promise<ModelPresence> {
  if (isOffline()) {
    throw new Error(offlineErrorMessage('provision search reranker'));
  }
  const already = checkRerankerPresence([process.cwd()]);
  if (already.present) {
    log(
      `reranker already provisioned: ${(already.bytes / 1e6).toFixed(0)}MB at ${already.resolvedPath}`,
    );
    return already;
  }
  log(`fetching ${RERANKER_MODEL_ID} — provisioning the cross-encoder reranker.`);
  const t = await loadTransformers({ retry: true });
  // text-classification pipeline loads the cross-encoder architecture.
  // No dtype override — ettin uses non-standard quantized filenames (e.g.
  // model_qint8_arm64.onnx) that don't match the _quantized suffix convention.
  // FP32 model.onnx is ~120MB for 32M params — acceptable for a reranker.
  await (t as any).pipeline('text-classification', RERANKER_MODEL_ID, { revision: 'main' });
  const after = checkRerankerPresence([process.cwd()]);
  if (!after.present)
    throw new Error('[doc eval] reranker provisioning ran but the weights are still not on disk.');
  log(`reranker provisioned: ${(after.bytes / 1e6).toFixed(0)}MB at ${after.resolvedPath}`);
  return after;
}

/** Fetch the ettin classifier head (three safetensors files, <1MB) so the
 *  upstream encoder can score in JS — no PyTorch export needed. */
export async function provisionRerankerHead(log: (m: string) => void): Promise<string> {
  if (isOffline()) {
    throw new Error(offlineErrorMessage('provision reranker classifier head'));
  }
  const { ETTIN_HEAD_DIRNAME, ETTIN_HEAD_FILES } = await import('../../memory/reranker-head.js');
  const { rerankerModelsDir } = await import('../../memory/memory-bridge.js');
  const headDir = path.join(rerankerModelsDir(), ETTIN_HEAD_DIRNAME);
  for (const rel of ETTIN_HEAD_FILES) {
    const dest = path.join(headDir, rel);
    if (fs.existsSync(dest)) continue;
    const url = `https://huggingface.co/${RERANKER_MODEL_ID}/resolve/main/${rel}`;
    const res = await fetch(url);
    if (!res.ok) throw new Error(`reranker head fetch failed: ${res.status} ${url}`);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    // Write to a temp name first so an interrupted download never looks complete.
    fs.writeFileSync(`${dest}.part`, Buffer.from(await res.arrayBuffer()));
    fs.renameSync(`${dest}.part`, dest);
  }
  log(`reranker head provisioned at ${headDir}`);
  return headDir;
}
