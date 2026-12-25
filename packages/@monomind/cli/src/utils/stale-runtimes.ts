/**
 * A downloaded runtime left behind when a release moved its pinned version:
 * the deps dir holds another version and the pinned one is nowhere. Only the
 * pinned version's hashes ship (optional-deps-locks.ts), so the older copy is
 * not loaded, and the feature stays off until the pinned one is downloaded.
 * Doctor, `init upgrade` and search answers say so from here.
 */

import {
  depsRoot,
  type EnsureOptions,
  installedVersions,
  OPTIONAL_DEPENDENCIES,
  type OptionalDependencyName,
  optionalDependencyPresent,
} from './optional-deps.js';

export interface StaleRuntime {
  name: OptionalDependencyName;
  /** The version this release pins. */
  wanted: string;
  /** Other versions found in the deps dir, oldest first. */
  installed: string[];
  /** The deps dir they are in. */
  dir: string;
}

/** Resolution hooks; tests replace them. */
export type StaleOptions = Pick<EnsureOptions, 'env' | 'resolveOwn' | 'host'>;

const FIXES: Record<OptionalDependencyName, string> = {
  '@huggingface/transformers':
    'run `monomind download-embeddings` (downloads the runtime, about 500 MB)',
  '@anthropic-ai/claude-agent-sdk':
    'run `monomind deps install` (about 300 MB), or the next Claude org run downloads it',
  '@puppeteer/browsers': 'the next `monomind browse` that needs it downloads it (about 2 MB)',
  'monofence-ai': 'the next command that needs it downloads it (under 1 MB)',
  '@opencode-ai/sdk':
    'run `monomind deps install opencode` (about 1 MB), or the next OpenCode turn downloads it',
};

export function staleRuntime(
  name: OptionalDependencyName,
  opts: StaleOptions = {},
): StaleRuntime | undefined {
  // An SDK installed without its native binary (#522) is still installed.
  if (optionalDependencyPresent(name, { ...opts, withoutSdkBinary: true })) return undefined;
  const env = opts.env ?? process.env;
  const wanted = OPTIONAL_DEPENDENCIES[name].version;
  const installed = installedVersions(name, env).filter((v) => v !== wanted);
  return installed.length ? { name, wanted, installed, dir: depsRoot(env) } : undefined;
}

export function staleRuntimes(opts: StaleOptions = {}): StaleRuntime[] {
  return (Object.keys(OPTIONAL_DEPENDENCIES) as OptionalDependencyName[])
    .map((name) => staleRuntime(name, opts))
    .filter((s): s is StaleRuntime => !!s);
}

export const staleRuntimeFix = (name: OptionalDependencyName): string => FIXES[name];

export function describeStaleRuntime(s: StaleRuntime): string {
  return (
    `${s.name}@${s.wanted} is not downloaded: ${s.dir} only holds ${s.installed.join(', ')} ` +
    '(this release pins a newer version, and the older copy is not loaded)'
  );
}

export function staleRuntimeNotice(s: StaleRuntime): string {
  return `${describeStaleRuntime(s)} — ${staleRuntimeFix(s.name)}`;
}

/** The line a code-graph search answer ends with while the runtime is stale, else ''. */
export function semanticDegradedNote(opts: StaleOptions = {}): string {
  const stale = staleRuntime('@huggingface/transformers', opts);
  return stale ? `\n\nSemantic ranking off (keyword only): ${staleRuntimeNotice(stale)}.` : '';
}

/** Why no embedding model could be used, for a search or store that went without one. */
export function embeddingUnavailableDetail(opts: StaleOptions = {}): string {
  if ((opts.env ?? process.env).MONOMIND_NO_LOCAL_EMBEDDINGS === '1')
    return 'local embeddings are switched off (MONOMIND_NO_LOCAL_EMBEDDINGS=1)';
  const name = '@huggingface/transformers';
  const stale = staleRuntime(name, opts);
  if (stale) return staleRuntimeNotice(stale);
  if (!optionalDependencyPresent(name, opts))
    return `the embedding runtime ${name}@${OPTIONAL_DEPENDENCIES[name].version} is not installed — ${staleRuntimeFix(name)}`;
  return 'the embedding model could not be loaded — run `monomind download-embeddings`, then `monomind doctor` if it persists';
}
