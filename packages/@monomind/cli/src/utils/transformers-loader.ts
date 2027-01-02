/**
 * Loads `@huggingface/transformers` (and with it onnxruntime, ~400 MB) through
 * the first-use installer in optional-deps.ts instead of by name, so
 * `npm install monomind` no longer pulls it for users who never embed anything.
 *
 *   - `loadTransformers()` imports the pinned copy monomind resolves itself (a
 *     source checkout's devDependency) or the one in `~/.monomind/deps`; when
 *     neither exists it installs the second one with the usual download notice,
 *     unless MONOMIND_NO_AUTO_INSTALL is set (the error then carries the manual
 *     command). `{ install: false }` never downloads: for callers that must
 *     stay offline, a missing runtime simply means "no semantic search".
 *   - A copy loaded from the deps dir keeps its model weights in
 *     `~/.monomind/models` (the deps dir is replaced on a version bump and is
 *     read-only inside org roles), via transformers' `env.cacheDir`. A copy in
 *     a checkout keeps the package's own `.cache`.
 *   - After a failed automatic install the next attempt waits an hour, so an
 *     offline machine does not sit in npm's timeout on every command.
 *   - After an upgrade that moved the pin (only an older version in the deps
 *     dir), nothing downloads on its own: a search must not start a 500 MB
 *     install. `retry` (the user asked) installs it.
 *   - Setup (`init` and its subcommands, inside `withoutRuntimeInstall`)
 *     never installs it on the side of seeding documents or running doctor;
 *     only a `retry` request there does.
 *
 * Teardown: onnxruntime is loaded by the same entry as before, so the
 * process-exit constraint of ADR-R001 is unchanged.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { isOffline } from './offline.mjs';
import {
  autoInstallDisabled,
  depsRoot,
  type EnsureOptions,
  ensureOptionalDependency,
  monomindHome,
  OptionalDependencyError,
  optionalDependencyOwnDir,
  optionalDependencyPresent,
} from './optional-deps.js';
import { staleRuntime, staleRuntimeNotice } from './stale-runtimes.js';

const NAME = '@huggingface/transformers';
const RETRY_AFTER_FAILURE_MS = 60 * 60 * 1000;
const TOKENIZER_CONFIG_FILE = 'tokenizer_config.json';
const TOKENIZER_CACHE_MARKER = `.${TOKENIZER_CONFIG_FILE}.transformersjs_cache_version`;
const TOKENIZER_CACHE_VERSION = '1';
const MAX_CACHE_WALK_DEPTH = 3;

export type Transformers = any;

export interface LoadTransformersOptions {
  /** Install the runtime when it is missing (default true). */
  install?: boolean;
  /** The user asked for it now: try even if an install failed within the hour,
   *  or if an upgrade left only an older version behind. */
  retry?: boolean;
  /** Resolution and install hooks; tests replace them. */
  ensure?: EnsureOptions;
}

const loaded: { value?: Promise<Transformers> } = {};
/** Kept on the shared `env` object while offline: monograph's embedder applies the
 *  same rule to it, and must restore the same value (transformers-embedder.ts). */
const REMOTE_BEFORE_OFFLINE = Symbol.for('monomind.allowRemoteModels.beforeOffline');

function applyOfflinePolicy(hf: Transformers, env: NodeJS.ProcessEnv): Transformers {
  const hfEnv = hf?.env;
  if (hfEnv && typeof hfEnv === 'object') {
    if (isOffline({ env })) {
      if (!(REMOTE_BEFORE_OFFLINE in hfEnv)) hfEnv[REMOTE_BEFORE_OFFLINE] = hfEnv.allowRemoteModels;
      hfEnv.allowRemoteModels = false;
    } else if (REMOTE_BEFORE_OFFLINE in hfEnv) {
      hfEnv.allowRemoteModels = hfEnv[REMOTE_BEFORE_OFFLINE];
      delete hfEnv[REMOTE_BEFORE_OFFLINE];
    }
  }
  return hf;
}

/** Set while setup runs: see `withoutRuntimeInstall`. */
const setupScope = new AsyncLocalStorage<true>();

/** Runs `fn`, and everything it awaits, without first-use installs of the
 *  runtime. A `retry` call (the user asked for the download) still installs. */
export function withoutRuntimeInstall<T>(fn: () => T): T {
  return setupScope.run(true, fn);
}

/** True while inside `withoutRuntimeInstall` (e.g. `monomind init` setup). */
export function isInSetupScope(): boolean {
  return setupScope.getStore() === true;
}

/** Where a runtime installed in the deps dir keeps model weights. */
export function modelCacheDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(monomindHome(env), 'models');
}

/** Whether the runtime can be loaded without a download. */
export function transformersInstalled(ensure: EnsureOptions = {}): boolean {
  return optionalDependencyPresent(NAME, ensure);
}

/** Where the model weights are (or would be) cached; null when no runtime is installed. */
export function transformersCacheDir(): string | null {
  const own = optionalDependencyOwnDir(NAME);
  if (own) return join(own, '.cache');
  return transformersInstalled() ? modelCacheDir() : null;
}

const failureMarker = (env: NodeJS.ProcessEnv): string =>
  join(monomindHome(env), '.transformers-install-failed');

function recentlyFailed(env: NodeJS.ProcessEnv): boolean {
  try {
    return Date.now() - statSync(failureMarker(env)).mtimeMs < RETRY_AFTER_FAILURE_MS;
  } catch {
    return false;
  }
}

function markFailed(env: NodeJS.ProcessEnv): void {
  try {
    mkdirSync(monomindHome(env), { recursive: true });
    writeFileSync(failureMarker(env), `${new Date().toISOString()}\n`);
  } catch {
    // best effort
  }
}

function pointCacheAtModels(hf: Transformers, env: NodeJS.ProcessEnv): void {
  const hfEnv = hf?.env;
  if (!hfEnv || typeof hfEnv.cacheDir !== 'string') return;
  const rel = relative(depsRoot(env), hfEnv.cacheDir);
  if (rel && rel !== '..' && !rel.startsWith(`..${sep}`)) hfEnv.cacheDir = modelCacheDir(env);
}

/**
 * `@huggingface/transformers` 4.4.0 bumped `tokenizer_config.json` to cache
 * version 1 and warns "Unable to refresh ..." on every offline or
 * `local_files_only` load when the marker beside a 4.3.2-cached copy is
 * absent. Seed version `1` beside existing cached `tokenizer_config.json`
 * files without overwriting newer markers or failing on read-only caches.
 */
export function ensureTokenizerCacheMarkers(cacheDir: string | null | undefined): void {
  if (!cacheDir) return;
  const walk = (dir: string, depth: number): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    let hasConfig = false;
    let hasMarker = false;
    for (const entry of entries) {
      if (entry.isFile()) {
        if (entry.name === TOKENIZER_CONFIG_FILE) hasConfig = true;
        else if (entry.name === TOKENIZER_CACHE_MARKER) hasMarker = true;
      } else if (
        entry.isDirectory() &&
        depth < MAX_CACHE_WALK_DEPTH &&
        !entry.name.startsWith('.')
      ) {
        walk(join(dir, entry.name), depth + 1);
      }
    }
    if (hasConfig && !hasMarker) {
      try {
        writeFileSync(join(dir, TOKENIZER_CACHE_MARKER), TOKENIZER_CACHE_VERSION, { flag: 'wx' });
      } catch {
        // best effort: read-only cache (e.g. sandboxed org role) or concurrent race
      }
    }
  };
  walk(cacheDir, 0);
}

async function load(
  install: boolean,
  retry: boolean,
  ensure: EnsureOptions,
): Promise<Transformers> {
  const env = ensure.env ?? process.env;
  if (!install && !transformersInstalled(ensure)) {
    throw new OptionalDependencyError(
      setupScope.getStore()
        ? `${NAME} is not installed and setup does not install it; run ` +
            '`monomind download-embeddings` or `monomind init --with-embeddings`.'
        : `${NAME} is not installed; run \`monomind download-embeddings\` to install it.`,
    );
  }
  const stale = install && !retry ? staleRuntime(NAME, ensure) : undefined;
  if (stale) throw new OptionalDependencyError(`${staleRuntimeNotice(stale)}.`);
  if (install && !retry && !transformersInstalled(ensure) && recentlyFailed(env)) {
    throw new OptionalDependencyError(
      `${NAME} could not be installed a moment ago; not retrying for an hour. ` +
        'Run `monomind download-embeddings` to try again.',
    );
  }
  try {
    const mod = await ensureOptionalDependency<Transformers>(NAME, ensure);
    // A CommonJS entry imported by path exposes the API on the namespace or on `default`.
    const hf = typeof mod?.pipeline === 'function' ? mod : (mod?.default ?? mod);
    pointCacheAtModels(hf, env);
    ensureTokenizerCacheMarkers(hf?.env?.cacheDir);
    return hf;
  } catch (err) {
    if (install && !autoInstallDisabled(env) && !transformersInstalled(ensure)) markFailed(env);
    throw err;
  }
}

/** The loaded `@huggingface/transformers` module; rejects when unavailable. */
export function loadTransformers(opts: LoadTransformersOptions = {}): Promise<Transformers> {
  const env = opts.ensure?.env ?? process.env;
  const retry = opts.retry === true;
  const install = opts.install !== false && (retry || !setupScope.getStore());
  const p = (loaded.value ??= load(install, retry, opts.ensure ?? {}));
  p.catch(() => {
    if (loaded.value === p) loaded.value = undefined;
  });
  return p.then((hf) => applyOfflinePolicy(hf, env));
}

/** Forgets the memoized module (tests). */
export function resetTransformersLoader(): void {
  loaded.value = undefined;
}
