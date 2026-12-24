/**
 * The local embedding pipeline: the one place `onnxruntime-node` is loaded for
 * embeddings (via @huggingface/transformers), used in process by the memory
 * bridge and by the embedding child (#897). Once it has run, the process is
 * subject to docs/adrs/ADR-R001-onnxruntime-process-teardown.md.
 *
 * First-use provisioning (Opportunity 9): when the default lightweight 384d
 * quantized model (`Snowflake/snowflake-arctic-embed-xs`, q8) is not yet on
 * disk, it is fetched once on first use unless opted out via
 * `MONOMIND_NO_AUTO_INSTALL=1`, running in CI or a test run, inside an org run,
 * inside setup (`withoutRuntimeInstall`), or within the failure cooldown.
 * The opt-in high-accuracy tier (`Alibaba-NLP/gte-modernbert-base`, 768d) is
 * never auto-provisioned implicitly. Any failure throws cleanly so callers
 * fail soft to FTS5 / keyword search.
 *
 * Split out of memory-bridge-backend.ts.
 */

import { mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { activeMemoryEmbeddingModel, missingEmbeddingFiles } from '../utils/embedding-models.js';
import { onnxThreadOptions } from '../utils/onnx-threads.js';
import { autoInstallDisabled, monomindHome } from '../utils/optional-deps.js';
import {
  isInSetupScope,
  type LoadTransformersOptions,
  loadTransformers,
} from '../utils/transformers-loader.js';
import { type EmbeddingTier, resolveEmbeddingTier } from './memory-bridge-core.js';

/** Documented asymmetric query prefix for Snowflake/snowflake-arctic-embed-xs
 *  (matches packages/@monomind/monograph/src/embeddings/transformers-embedder.ts). */
export const ARCTIC_QUERY_PREFIX = 'Represent this sentence for searching relevant passages: ';

export type EmbedKind = 'document' | 'query';

export type Embedder = ((text: string, kind?: EmbedKind) => Promise<Float32Array>) & {
  embedQuery(text: string): Promise<Float32Array>;
  embedDocument(text: string): Promise<Float32Array>;
  tier?: EmbeddingTier;
};

/** Format input text for the active embedding tier: queries on the 384d
 *  arctic-embed-xs tier receive Snowflake's retrieval prefix; stored documents
 *  stay unprefixed (no re-index needed), and the 768d high tier stays byte-identical. */
export function formatEmbeddingInput(
  text: string,
  kind: EmbedKind = 'document',
  tier: EmbeddingTier = resolveEmbeddingTier(),
): string {
  if (kind === 'query' && tier === 'fast') return `${ARCTIC_QUERY_PREFIX}${text}`;
  return text;
}

/** Wrap a raw single-text embedder with explicit document vs query helpers. */
export function createEmbedder(
  raw: (text: string) => Promise<Float32Array>,
  tier: EmbeddingTier,
): Embedder {
  const embedDocument = (text: string): Promise<Float32Array> =>
    raw(formatEmbeddingInput(text, 'document', tier));
  const embedQuery = (text: string): Promise<Float32Array> =>
    raw(formatEmbeddingInput(text, 'query', tier));
  const fn = ((text: string, kind: EmbedKind = 'document') =>
    kind === 'query' ? embedQuery(text) : embedDocument(text)) as Embedder;
  fn.embedDocument = embedDocument;
  fn.embedQuery = embedQuery;
  fn.tier = tier;
  return fn;
}

const PROVISION_COOLDOWN_MS = 60 * 60 * 1000;
const CI_ENV_VARS = [
  'CI',
  'CONTINUOUS_INTEGRATION',
  'GITHUB_ACTIONS',
  'GITLAB_CI',
  'CIRCLECI',
  'JENKINS_URL',
  'BUILDKITE',
  'TF_BUILD',
] as const;

function isCIEnv(env: NodeJS.ProcessEnv): boolean {
  return CI_ENV_VARS.some((k) => {
    const v = env[k];
    return typeof v === 'string' && v.length > 0 && v !== '0' && v.toLowerCase() !== 'false';
  });
}

function isOrgRunEnv(env: NodeJS.ProcessEnv): boolean {
  return Boolean(env.MONOMIND_ORG_RUN || env.MONOMIND_ORG_ROLE || env.MONOMIND_ORG_NAME);
}

function cooldownMarker(env: NodeJS.ProcessEnv): string {
  return join(monomindHome(env), '.embedding-provision-failed');
}

function inProvisionCooldown(env: NodeJS.ProcessEnv): boolean {
  try {
    return Date.now() - statSync(cooldownMarker(env)).mtimeMs < PROVISION_COOLDOWN_MS;
  } catch {
    return false;
  }
}

function markProvisionFailed(env: NodeJS.ProcessEnv): void {
  try {
    mkdirSync(monomindHome(env), { recursive: true });
    writeFileSync(cooldownMarker(env), `${new Date().toISOString()}\n`);
  } catch {
    // best effort
  }
}

/** Clear the auto-provision failure cooldown marker (tests). */
export function resetAutoProvisionCooldown(env: NodeJS.ProcessEnv = process.env): void {
  try {
    rmSync(cooldownMarker(env), { force: true });
  } catch {
    // ignore
  }
}

/** Pure policy decision: may we auto-provision the missing default model now? */
export function canAutoProvisionEmbeddingModel(
  opts: { env?: NodeJS.ProcessEnv; tier?: EmbeddingTier; inSetupScope?: boolean } = {},
): boolean {
  const env = opts.env ?? process.env;
  const tier = opts.tier ?? resolveEmbeddingTier(env);
  if (tier !== 'fast') return false;
  if (autoInstallDisabled(env)) return false;
  if (env.MONOMIND_NO_LOCAL_EMBEDDINGS === '1') return false;
  if (isCIEnv(env)) return false;
  // A test run must never fetch real weights (it inherits to spawned children).
  if (env.VITEST) return false;
  if (isOrgRunEnv(env)) return false;
  if (opts.inSetupScope ?? isInSetupScope()) return false;
  return true;
}

/** Load the active memory/document embedding model from cache, or provision the
 *  default 384d q8 model on first use when allowed. Throws when unavailable so
 *  callers fail soft to FTS5 / keyword search. */
export async function loadLocalEmbedder(options?: LoadTransformersOptions): Promise<Embedder> {
  const env = options?.ensure?.env ?? process.env;
  const tier = resolveEmbeddingTier(env);
  const model = activeMemoryEmbeddingModel(env);
  const allowAutoProvision =
    options?.install !== false && canAutoProvisionEmbeddingModel({ env, tier });

  const hf = await loadTransformers(allowAutoProvision ? options : { ...options, install: false });
  const cacheDir = (hf as any).env?.cacheDir;
  let localOnly = true;

  if (typeof cacheDir === 'string') {
    const missing = missingEmbeddingFiles(model, cacheDir);
    if (missing.length) {
      if (!allowAutoProvision) {
        const hint =
          tier === 'high'
            ? 'run `monomind download-embeddings --tier high`'
            : 'run `monomind download-embeddings`';
        throw new Error(`model not on disk (missing ${missing.join(', ')}) — ${hint}`);
      }
      if (inProvisionCooldown(env)) {
        throw new Error(
          `embedding model auto-provision is in cooldown after a recent failure — run \`monomind download-embeddings\``,
        );
      }
      localOnly = false;
      console.error(
        `[monomind] Provisioning default embedding model (${model.id}, ${model.dtype}) into ${cacheDir}. ` +
          'Set MONOMIND_NO_AUTO_INSTALL=1 to disable.',
      );
    }
  }

  // revision must be a git ref — 'main' is the HF default; 'default' 404s and
  // silently killed embeddings (every search degraded to keyword matching).
  // dtype pinned explicitly: transformers.js logs a "dtype not specified"
  // warning to the console on every load otherwise (leaks into CLI output).
  let extractor: any;
  try {
    extractor = await (hf as any).pipeline('feature-extraction', model.id, {
      revision: 'main',
      dtype: model.dtype,
      local_files_only: localOnly,
      ...onnxThreadOptions(),
    });
  } catch (err) {
    if (!localOnly) markProvisionFailed(env);
    throw err;
  }

  return createEmbedder(async (input: string) => {
    const output = await extractor(input, { pooling: 'cls', normalize: true });
    return new Float32Array(output.data);
  }, tier);
}
