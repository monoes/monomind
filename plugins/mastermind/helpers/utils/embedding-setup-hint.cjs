'use strict';
/**
 * One-time SessionStart setup hint when the local embedding model needed for
 * semantic memory search is missing on disk.
 *
 * Pure filesystem checks (Node built-ins only) — never imports
 * `@huggingface/transformers`, never touches the network, and never downloads
 * anything automatically. Mirrors the model specs and weight checks in
 * `packages/@monomind/cli/src/utils/embedding-models.ts` and
 * `packages/@monomind/monograph/src/embeddings/model-weights.ts`.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { monomindDir } = require('./setup-dir.cjs');
const { isOffline } = require('./offline.cjs');

var HIGH_EMBEDDING_MODEL = 'Alibaba-NLP/gte-modernbert-base';
var FAST_EMBEDDING_MODEL = 'Snowflake/snowflake-arctic-embed-xs';
var SUPPORT_FILES = ['config.json', 'tokenizer.json', 'tokenizer_config.json'];
var WEIGHT_FILES = { fp32: 'onnx/model.onnx', q8: 'onnx/model_quantized.onnx' };
var MIN_WEIGHT_BYTES = 1000000;

function resolveMemoryEmbeddingModel(env) {
  env = env || process.env;
  var tier = String(env.MONOMIND_EMBEDDING_TIER || '').trim().toLowerCase();
  if (tier === 'fast' || (tier !== 'high' && String(env.MONOMIND_EMBEDDING_MODEL || '').trim() === FAST_EMBEDDING_MODEL)) {
    return { tier: 'fast', id: FAST_EMBEDDING_MODEL, dtype: 'q8' };
  }
  return { tier: 'high', id: HIGH_EMBEDDING_MODEL, dtype: 'q8' };
}

function usableFile(filePath, minBytes) {
  try {
    var st = fs.statSync(filePath);
    return st.isFile() && st.size > minBytes;
  } catch (_) {
    return false;
  }
}

function hasModelInDir(cacheDir, model) {
  if (!cacheDir) return false;
  var weight = WEIGHT_FILES[model.dtype] || WEIGHT_FILES.q8;
  for (var i = 0; i < SUPPORT_FILES.length; i++) {
    if (!usableFile(path.join(cacheDir, model.id, SUPPORT_FILES[i]), 0)) return false;
  }
  return usableFile(path.join(cacheDir, model.id, weight), MIN_WEIGHT_BYTES);
}

function candidateCacheDirs(cwd, helpersDir, env) {
  env = env || process.env;
  var home = String(env.MONOMIND_HOME || '').trim() || path.join(os.homedir(), '.monomind');
  var dirs = [
    path.join(home, 'models'),
    path.join(cwd, 'node_modules', '@huggingface', 'transformers', '.cache'),
    path.join(cwd, 'packages', '@monomind', 'cli', 'node_modules', '@huggingface', 'transformers', '.cache'),
  ];
  if (helpersDir) {
    dirs.push(
      path.resolve(helpersDir, '..', '..', 'node_modules', '@huggingface', 'transformers', '.cache'),
      path.resolve(helpersDir, '..', '..', '..', '@huggingface', 'transformers', '.cache'),
    );
  }
  return dirs;
}

function hasCachedEmbeddingModel(cwd, helpersDir, env) {
  var model = resolveMemoryEmbeddingModel(env);
  var dirs = candidateCacheDirs(cwd, helpersDir, env);
  for (var i = 0; i < dirs.length; i++) {
    if (hasModelInDir(dirs[i], model)) return true;
  }
  return false;
}

/**
 * Return a one-time setup hint line when semantic memory cannot run because
 * the local embedding model is not downloaded, or null otherwise.
 *
 * Writes an exclusive marker under `.monomind/notices/semantic-memory-setup.json`
 * so the hint is shown once per project (fail-closed if unwritable).
 */
function semanticMemorySetupHint(cwd, opts) {
  opts = opts || {};
  var env = opts.env || process.env;
  if (String(env.MONOMIND_SDK_AGENT || '') === '1') return null;
  if (String(env.MONOMIND_HOOK_STDOUT_DISCARDED || '') === '1') return null;
  var disabled = String(env.MONOMIND_NO_LOCAL_EMBEDDINGS || '').trim().toLowerCase();
  if (disabled === '1' || disabled === 'true') return null;
  if (opts.source === 'compact') return null;
  if (hasCachedEmbeddingModel(cwd, opts.helpersDir, env)) return null;

  var markerPath = path.join(monomindDir(cwd), 'notices', 'semantic-memory-setup.json');
  try {
    fs.mkdirSync(path.dirname(markerPath), { recursive: true });
    fs.writeFileSync(markerPath, JSON.stringify({ shownAt: new Date().toISOString() }), { flag: 'wx' });
  } catch (_) {
    return null; // already shown (EEXIST) or unwritable (fail closed)
  }

  var model = resolveMemoryEmbeddingModel(env);
  var cmd = model.tier === 'fast'
    ? 'monomind download-embeddings --tier fast'
    : 'monomind download-embeddings';
  if (isOffline({ cwd: cwd, env: env })) {
    return '[SEMANTIC_SETUP] Semantic memory search is off (local embedding model not downloaded; offline). Run once while online: ' + cmd;
  }
  return '[SEMANTIC_SETUP] Semantic memory search is off (local embedding model not downloaded). Run once to enable: ' + cmd;
}

module.exports = {
  resolveMemoryEmbeddingModel: resolveMemoryEmbeddingModel,
  hasCachedEmbeddingModel: hasCachedEmbeddingModel,
  semanticMemorySetupHint: semanticMemorySetupHint,
};
