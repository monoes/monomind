/**
 * Memory Bridge — the lazy per-path backend cache, the process-wide local
 * models (embedder + cross-encoder reranker) and their kill switch, and
 * bridge lifecycle. Owns all of that module-level state; other bridge
 * modules only read it. Split out of memory-bridge.ts, which re-exports the
 * public symbols.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { isOffline, offlineErrorMessage } from '../utils/offline.mjs';
import { onnxThreadOptions } from '../utils/onnx-threads.js';
import { loadTransformers } from '../utils/transformers-loader.js';
import { childEmbedder, embedChildAvailable, shutdownEmbedChild } from './embed-child-client.js';
import { type Embedder, loadLocalEmbedder } from './local-embedder.js';
import { activeBridgeEmbeddingSpec, logBridgeError } from './memory-bridge-core.js';
import { getDbPath, getGlobalBrainDir, projectStore } from './memory-bridge-paths.js';
import { isDamageError, storeFailureMessage } from './memory-store-health.js';
import { rerankerModelsDir, resolveRerankerSource } from './reranker-head.js';
import { loadRerankerScorer } from './reranker-scorer.js';

// ===== Lazy per-path backend cache =====
//
// One backend PER resolved store directory (project store, global brain, test
// fixtures) — the old module-level singleton bound the whole process to the
// FIRST dbPath it saw and silently served every later caller from that store,
// which both blocked the global brain and could misroute org memory.
// The embedding model stays process-wide: it's the expensive part and is
// store-independent.

interface BackendSlot {
  promise: Promise<any> | null;
  instance: any | null;
  available: boolean | null;
  attempts: number;
}
const backendSlots = new Map<string, BackendSlot>();
const MAX_BACKEND_SLOTS = 5;
export let _embedder: Embedder | null = null;
let _embedderPromise: Promise<void> | null = null;
/** When the last load failed: every store and search asks for the embedder, so
 *  a machine without the model must not retry the load each time. */
let _embedderFailedAt = 0;
const EMBEDDER_RETRY_MS = 60_000;

/** Embed a stored document/passage (unprefixed on every tier; no re-index needed). */
export async function embedDocument(text: string): Promise<Float32Array | null> {
  if (!_embedder) return null;
  return _embedder.embedDocument ? _embedder.embedDocument(text) : _embedder(text, 'document');
}

/** Embed a search query (applies Snowflake's query prefix on the 384d fast tier;
 *  byte-identical to document embedding on the 768d high tier). */
export async function embedQuery(text: string): Promise<Float32Array | null> {
  if (!_embedder) return null;
  return _embedder.embedQuery ? _embedder.embedQuery(text) : _embedder(text, 'query');
}
const MAX_INIT_ATTEMPTS = 3;

/** Stores that are there but cannot be used, by directory. A caller that gets
 *  no answer from the bridge asks here before treating the store as absent. */
const storeFailures = new Map<string, string>();

/** Why the store at `dbPath` cannot be used, or null when nothing says so. */
export function bridgeStoreFailure(dbPath?: string): string | null {
  return storeFailures.get(getDbPath(dbPath)) ?? null;
}

/** A query that failed because the file is damaged; other errors are not
 *  about the store and are left to the caller. */
export function noteStoreError(dbPath: string | undefined, error: unknown): string | null {
  if (!isDamageError(error)) return null;
  const dir = getDbPath(dbPath);
  const message = storeFailureMessage(path.join(dir, 'memory.db'), error);
  storeFailures.set(dir, message);
  return message;
}

// Process-local switch that keeps both local ONNX models (embedder + reranker)
// out of THIS process. The reranker then stays off; the embedder runs in a
// child process (#897), unless MONOMIND_NO_LOCAL_EMBEDDINGS=1 turns it off.
// Org runs flip this instead of setting env vars,
// because process.env is inherited by every child — each role's CLI and every
// command a role runs through Bash — which silently degraded a role's own
// `monomind memory search` to keyword-only (#249).
let _localModelsDisabled = false;

/** Disable local model loads for THIS process only (see `org run`/`org serve`). */
export function disableLocalModels(): void {
  _localModelsDisabled = true;
}

export function localEmbeddingsDisabled(): boolean {
  return _localModelsDisabled || process.env.MONOMIND_NO_LOCAL_EMBEDDINGS === '1';
}

export function rerankerDisabled(): boolean {
  return _localModelsDisabled || process.env.MONOMIND_RERANKER === '0';
}

// ===== Lazy cross-encoder reranker (ettin-32m) =====
//
// Same ORT constraints as the embedder (ADR-R001). Loaded only when the first
// search with >1 candidate completes — never on store, never on startup.
// Disabled with MONOMIND_RERANKER=0.
//
// The upstream HF ONNX file for ettin-reranker-32m-v1 only contains the base
// ModernBERT encoder (outputs last_hidden_state, no logits). The classifier
// head lives in separate sentence-transformers module safetensors files
// (2_Dense, 3_LayerNorm, 4_Dense). Two ways to score, in order of preference:
//  - a self-exported ONNX with the head baked in (scripts/export-ettin-onnx.py,
//    needs PyTorch) under ~/.monomind/models/ettin-reranker-32m-v1-onnx/
//  - the upstream encoder plus the head applied in JS (reranker-head.ts), from
//    head files in ~/.monomind/models/ettin-reranker-32m-v1-head/.
// `download-embeddings`, `init --with-embeddings` and `doc eval
// --provision-model` fetch the encoder and head; search never downloads them.
// With neither, the reranker does not load: the upstream encoder alone cannot
// score, and loading it anyway ran the model on every search for nothing.

export { BRIDGE_RERANKER_MODEL, rerankerModelsDir } from './reranker-head.js';

/** How the reranker is scoring, or null when it is not loaded. */
let _rerankerKind: 'export' | 'head' | null = null;
export function rerankerKind(): 'export' | 'head' | null {
  return _rerankerKind;
}

export let _reranker: ((query: string, passage: string) => Promise<number>) | null = null;
export let _rerankerPromise: Promise<void> | null = null;

/** Pre-load the cross-encoder reranker model. Idempotent, no-op when
 *  MONOMIND_RERANKER=0. Exported so the eval harness can force-load before
 *  the network guard blocks model downloads. */
export async function loadReranker(): Promise<void> {
  if (_reranker) return;
  if (rerankerDisabled()) return;
  if (!_rerankerPromise) {
    _rerankerPromise = (async () => {
      try {
        const source = resolveRerankerSource(rerankerModelsDir());
        if (!source) return; // nothing that can score — stay unloaded (no per-search cost)

        const hf = await loadTransformers({ install: false });
        const scorer = await loadRerankerScorer(hf, source, {
          local_files_only: true,
          ...onnxThreadOptions(),
        });
        _reranker = scorer.score;
        _rerankerKind = source.kind;
      } catch (e) {
        _rerankerPromise = null; // allow retry
        if (process.env.DEBUG || process.env.MONOMIND_DEBUG)
          console.error('[memory-bridge] reranker failed to load:', e);
      }
    })();
  }
  await _rerankerPromise;
}

/** Rerank an array of results using the cross-encoder. Mutates nothing; returns
 *  a new sorted array with reranker scores in provenance. */
export async function rerankResults(
  query: string,
  results: any[],
  limit: number,
): Promise<{ reranked: any[]; applied: boolean }> {
  const reranker = _reranker;
  if (!reranker || results.length <= 1) return { reranked: results, applied: false };
  try {
    const scored = await Promise.all(
      results.map(async (r) => {
        const rerankerScore = await reranker(query, r.content || '');
        return {
          ...r,
          score: rerankerScore,
          provenance: `${r.provenance ?? ''}→rerank:${rerankerScore.toFixed(3)}`,
        };
      }),
    );
    scored.sort((a, b) => b.score - a.score);
    return { reranked: scored.slice(0, limit), applied: true };
  } catch (e) {
    if (process.env.DEBUG || process.env.MONOMIND_DEBUG)
      console.error('[memory-bridge] reranking failed — returning original order:', e);
    return { reranked: results, applied: false };
  }
}

/** Flush after mutations: the sql.js fallback backend is in-memory WASM and
 *  only reaches disk via persist(); the CLI process is short-lived, so waiting
 *  for an auto-persist interval would lose writes. No-op on better-sqlite3. */
export async function flushBackend(backend: any): Promise<void> {
  try {
    await backend?.persist?.();
  } catch (e) {
    logBridgeError('flushBackend', e); /* best effort */
  }
}

/** Loads the local embedding model.
 *
 *  This is the single point where `onnxruntime-node` enters the CLI process
 *  (via @huggingface/transformers). Once it has run, the process is subject to
 *  docs/adrs/ADR-R001-onnxruntime-process-teardown.md: calling process.exit()
 *  will abort with SIGABRT ("mutex lock failed") instead of exiting cleanly,
 *  and disposing the pipeline first does not help.
 *
 *  Anything that reaches this — `doctor`, `memory store`, `memory search`, the
 *  MCP memory tools — inherits that constraint, which is why it bit commands
 *  that look nothing like ML work. Adding a new caller is fine; adding a new
 *  process-exit path is not. */
async function loadEmbedder(): Promise<void> {
  if (_embedder) return;
  // MONOMIND_NO_LOCAL_EMBEDDINGS: skip the native pipeline() load entirely.
  // On some machines @huggingface/transformers' ONNX runtime crashes the
  // whole process with a native `libc++abi terminate` (a mutex failure
  // inside the tokenizer backend) rather than throwing a catchable JS
  // error — the try/catch below only protects against normal failures
  // (missing cache, bad revision, offline), not that. Everything that
  // reads _embedder already tolerates it being unset (keyword-only
  // fallback), so skipping the call is the only way to actually avoid the
  // crash rather than just failing to catch it. Anyone can opt in with the
  // env var.
  if (process.env.MONOMIND_NO_LOCAL_EMBEDDINGS === '1') return;
  // Org runs (disableLocalModels()) must survive such a crash: they embed in a
  // child process, so only the child can die.
  if (_localModelsDisabled) {
    if (embedChildAvailable()) _embedder = childEmbedder;
    return;
  }
  if (Date.now() - _embedderFailedAt < EMBEDDER_RETRY_MS) return;
  if (!_embedderPromise) {
    _embedderPromise = (async () => {
      try {
        _embedder = await loadLocalEmbedder();
      } catch (e) {
        _embedderPromise = null; // allow a later retry (e.g. first call offline)
        _embedderFailedAt = Date.now();
        if (process.env.DEBUG || process.env.MONOMIND_DEBUG)
          console.error(
            '[memory-bridge] embedding model failed to load — store and search without vectors:',
            e,
          );
      }
    })();
  }
  await _embedderPromise;
}

/** Fetches the local embedding model into the transformers cache so later
 *  loadEmbedder() calls (local_files_only) find it. Same model, revision and
 *  dtype as loadEmbedder() — only the network is allowed here, which is why it
 *  is reserved for explicit opt-in steps (`init --with-embeddings`). Throws
 *  when the model cannot be fetched (offline, disabled, package missing);
 *  callers degrade. Loads onnxruntime, so ADR-R001 applies to the caller. */
export async function downloadEmbeddingModel(): Promise<void> {
  if (isOffline()) throw new Error(offlineErrorMessage('download embedding models'));
  if (localEmbeddingsDisabled())
    throw new Error('local embeddings are disabled (MONOMIND_NO_LOCAL_EMBEDDINGS=1)');
  const spec = activeBridgeEmbeddingSpec();
  // An explicit request: it may download a runtime an upgrade left stale.
  const hf = await loadTransformers({ retry: true });
  await (hf as any).pipeline('feature-extraction', spec.id, {
    revision: 'main',
    dtype: spec.dtype,
  });
  _embedderFailedAt = 0; // the next load can find it now
}

/**
 * Open the native SQLite backend, falling back to sql.js only when better-sqlite3
 * itself cannot be loaded. Any other failure (locked, corrupt, unwritable database)
 * is about the database, not the engine: sql.js would open a stale in-memory copy of
 * the same file and later overwrite it, so the error is surfaced instead.
 */
export async function openBackendWithFallback(mod: any, cfg: object): Promise<any> {
  try {
    const backend = new mod.SQLiteBackend(cfg);
    await backend.initialize();
    return backend;
  } catch (e) {
    if ((e as { code?: string })?.code !== 'MEMORY_NATIVE_UNAVAILABLE') throw e;
    if (process.env.DEBUG || process.env.MONOMIND_DEBUG)
      console.error('[memory-bridge] better-sqlite3 unavailable — using sql.js backend:', e);
    try {
      const backend = new mod.SqlJsBackend(cfg);
      await backend.initialize();
      return backend;
    } catch (fallbackErr) {
      const nativeMsg = e instanceof Error ? e.message : String(e);
      const isNodeCause =
        (e as { reason?: string })?.reason === 'node-version' || /Node\.js\b/i.test(nativeMsg);
      if (isNodeCause) {
        const fallbackMsg = (
          fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr)
        ).replace(/;\s*install better-sqlite3 \(or rebuild it\) instead\.?$/i, '.');
        throw Object.assign(
          new Error(`${nativeMsg}. Fallback to sql.js also failed: ${fallbackMsg}`),
          {
            code: (fallbackErr as { code?: string })?.code ?? 'MEMORY_NATIVE_UNAVAILABLE',
            reason: 'node-version',
            cause: fallbackErr,
          },
        );
      }
      throw fallbackErr;
    }
  }
}

export interface GetBackendOptions {
  /** Skip loading the local ONNX embedding model (read-only / count / stats opens). */
  loadEmbedder?: boolean;
}

export async function getBackend(
  dbPath?: string,
  options?: GetBackendOptions,
): Promise<any | null> {
  const wantEmbedder = options?.loadEmbedder !== false;
  const dir = getDbPath(dbPath);
  let slot = backendSlots.get(dir);
  if (!slot) {
    if (backendSlots.size >= MAX_BACKEND_SLOTS) {
      const oldest = backendSlots.keys().next().value!;
      const evicted = backendSlots.get(oldest);
      // shutdownBridge() below uses .shutdown() — that's the real method these
      // backends expose. .close() doesn't exist on either backend class, so this
      // resolved to undefined via the optional chain every time and never actually
      // released the connection: every 6th distinct database path opened in this
      // process leaked the oldest slot's connection for the process lifetime.
      try {
        await evicted?.instance?.shutdown?.();
      } catch (e) {
        logBridgeError('getBackend.evictedShutdown', e); /* best effort */
      }
      backendSlots.delete(oldest);
    }
    slot = { promise: null, instance: null, available: null, attempts: 0 };
    backendSlots.set(dir, slot);
  }
  if (slot.available === false) return null;
  if (slot.attempts >= MAX_INIT_ATTEMPTS) {
    slot.available = false;
    return null;
  }

  const attachEmbedder = async (backend: any): Promise<any> => {
    if (!backend || !wantEmbedder) return backend;
    if (!_embedder) await loadEmbedder();
    if (_embedder) {
      backend.setEmbeddingGenerator?.((text: string) => _embedder!.embedDocument(text));
    }
    return backend;
  };

  if (slot.instance) return attachEmbedder(slot.instance);

  if (!slot.promise) {
    slot.promise = (async () => {
      // Once the engine is imported, a failure is about this store.
      let engineLoaded = false;
      try {
        const mod = await import('@monoes/memory');
        engineLoaded = true;

        // Local SQLite engine (LanceDB replaced 2026-07): better-sqlite3 when its
        // native binding loads, sql.js (pure WASM) otherwise — both persist text
        // AND embeddings, so vectors are always recomputable/derivable data.
        fs.mkdirSync(dir, { recursive: true });
        // Origin marker: records which project this data dir belongs to, so
        // `monomind cleanup --data` can verifiably prune dirs whose project
        // no longer exists (the dir-name hash is one-way). Best-effort; never
        // written for the global brain (it has no single origin project).
        if (dir !== getGlobalBrainDir()) {
          try {
            // MUST be the same path projectStore() hashed into the slug. If
            // this recorded the raw cwd, running any memory command from a
            // package subdirectory would stamp that subdirectory into the
            // project-root-keyed dir — and deleting the subdirectory later
            // would make `cleanup --data` prune the WHOLE project's brain as
            // orphaned.
            const project = projectStore();
            fs.writeFileSync(
              path.join(project.dir, 'origin.json'),
              `${JSON.stringify({ path: project.root, updatedAt: new Date().toISOString() })}\n`,
              'utf-8',
            );
          } catch (e) {
            logBridgeError('getBackend.originWrite', e); /* non-fatal */
          }
        }
        const cfg = {
          databasePath: path.join(dir, 'memory.db'),
          walMode: true,
          optimize: true,
          defaultNamespace: 'default',
          embeddingGenerator: _embedder
            ? (text: string) => _embedder!.embedDocument(text)
            : undefined,
          // R3: when the MCP server and a CLI hook subprocess hit the same
          // memory.db at the same time, SQLite returns SQLITE_BUSY and the
          // bridge silently no-ops. busy_timeout tells SQLite to wait up to
          // 5s for a lock before giving up, which covers the normal handoff
          // window. The native @monoes/memory backend reads this key.
          busyTimeoutMs: 5000,
        };

        const origLog = console.log;
        console.log = (...args: unknown[]) => {
          const msg = String(args[0] ?? '');
          if (msg.includes('Transformers.js') || msg.includes('Loading model')) return;
          origLog.apply(console, args);
        };
        let backend: any;
        try {
          backend = await openBackendWithFallback(mod, cfg);
        } finally {
          console.log = origLog;
        }

        slot.instance = backend;
        slot.available = true;
        storeFailures.delete(dir);
        return backend;
      } catch (e) {
        slot.attempts++;
        slot.promise = null;
        if (slot.attempts >= MAX_INIT_ATTEMPTS) slot.available = false;
        if (engineLoaded)
          storeFailures.set(dir, storeFailureMessage(path.join(dir, 'memory.db'), e));
        logBridgeError('getBackend', e);
        return null;
      }
    })();
  }

  return attachEmbedder(await slot.promise);
}

// ===== Availability / lifecycle =====

export async function isBridgeAvailable(dbPath?: string): Promise<boolean> {
  const backend = await getBackend(dbPath);
  return !!backend;
}

export async function shutdownBridge(): Promise<void> {
  for (const slot of backendSlots.values()) {
    if (slot.instance) {
      try {
        await slot.instance.shutdown();
      } catch (e) {
        logBridgeError('bridgeShutdown.slotShutdown', e); /* ignore */
      }
    }
  }
  backendSlots.clear();
  storeFailures.clear();
  shutdownEmbedChild();
  _embedder = null;
  _embedderPromise = null;
  _embedderFailedAt = 0;
  _reranker = null;
  _rerankerPromise = null;
}
