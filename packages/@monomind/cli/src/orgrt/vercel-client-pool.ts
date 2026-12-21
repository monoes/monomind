// packages/@monomind/cli/src/orgrt/vercel-client-pool.ts
/**
 * In-process SDK module and provider client cache for `monomind agent serve`
 * (#929 gap 2).
 *
 * Keeps the `ai` SDK module and constructed Vercel provider clients loaded
 * across turns while strictly isolating requests by vendor, base URL, API key,
 * and caller profile. Raw API keys are hashed (SHA-256) into the cache key and
 * never stored or echoed.
 */

import { createHash } from 'node:crypto';
import { loadVercelProvider, type VercelProviderDef } from './vercel-providers.js';

export type ModelFactory = (modelId: string) => any;

export interface VercelClientPoolOptions {
  /** Maximum cached provider clients (LRU eviction, default 32). */
  max?: number;
  /** Idle expiry per client in milliseconds (default 10 minutes). */
  idleMs?: number;
  /** Test seam for constructing a provider client. */
  loadProvider?: typeof loadVercelProvider;
  /** Test seam for loading the `ai` SDK core module. */
  loadAi?: () => Promise<any>;
}

export interface VercelClientRequest {
  credential?: string;
  baseUrl?: string;
  profile?: string;
}

interface CacheEntry {
  factory: ModelFactory;
  profile: string;
  timer: NodeJS.Timeout;
}

let cachedAiModule: Promise<any> | null = null;

/** Load and cache the `ai` SDK core module in-process. */
export function loadAiSdk(): Promise<any> {
  if (!cachedAiModule) {
    const aiSpec = 'ai';
    cachedAiModule = import(/* @vite-ignore */ aiSpec).catch(() => {
      cachedAiModule = null;
      throw new Error('VercelAgentRunner requires the "ai" package. Install it: npm install ai');
    });
  }
  return cachedAiModule;
}

/** Warm-load the `ai` SDK module at `agent serve` startup (best-effort). */
export async function preloadVercelSdk(): Promise<void> {
  await loadAiSdk();
}

/** SHA-256 digest of everything that identifies a provider client. Raw keys
 *  are never held in map keys or logged. */
function clientCacheKey(def: VercelProviderDef, req: VercelClientRequest): string {
  const effectiveBaseUrl = req.baseUrl ?? def.defaultBaseUrl ?? '';
  return createHash('sha256')
    .update(
      JSON.stringify([
        def.vendor,
        def.package,
        def.factory,
        Boolean(def.isOpenAiCompatible),
        effectiveBaseUrl,
        req.credential ?? '',
        req.profile ?? '',
      ]),
    )
    .digest('hex');
}

export class VercelClientPool {
  private readonly max: number;
  private readonly idleMs: number;
  private readonly loadProvider: typeof loadVercelProvider;
  private readonly loadAi: () => Promise<any>;
  private readonly entries = new Map<string, CacheEntry>();
  private aiModulePromise: Promise<any> | null = null;

  constructor(opts: VercelClientPoolOptions = {}) {
    this.max = Math.max(1, opts.max ?? 32);
    this.idleMs = Math.max(1, opts.idleMs ?? 600_000);
    this.loadProvider = opts.loadProvider ?? loadVercelProvider;
    this.loadAi = opts.loadAi ?? loadAiSdk;
  }

  get size(): number {
    return this.entries.size;
  }

  /** Test inspection helper: returns the hashed cache keys only. */
  debugKeys(): IterableIterator<string> {
    return this.entries.keys();
  }

  /** Return the cached `ai` SDK module, loading it once on first use. */
  loadAiSdk(): Promise<any> {
    if (!this.aiModulePromise) {
      this.aiModulePromise = this.loadAi().catch((err) => {
        this.aiModulePromise = null;
        throw err;
      });
    }
    return this.aiModulePromise;
  }

  /** Return a cached provider client for `(def, apiKey, baseUrl, profile)`,
   *  creating and caching one on a miss. */
  async get(def: VercelProviderDef, req: VercelClientRequest = {}): Promise<ModelFactory> {
    const key = clientCacheKey(def, req);
    const existing = this.entries.get(key);
    if (existing) {
      this.refresh(key, existing);
      return existing.factory;
    }

    const factory = await this.loadProvider(def, req.credential, req.baseUrl);
    // Re-check in case a concurrent turn populated the same key while awaiting.
    const raced = this.entries.get(key);
    if (raced) {
      this.refresh(key, raced);
      return raced.factory;
    }

    const entry: CacheEntry = {
      factory,
      profile: req.profile ?? '',
      timer: this.armTimer(key),
    };
    this.entries.set(key, entry);
    while (this.entries.size > this.max) {
      const oldest = this.entries.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.evict(oldest);
    }
    return factory;
  }

  /** Evict cached clients for a profile, or all clients when omitted. */
  close(profile?: string): void {
    for (const [key, entry] of this.entries) {
      if (profile !== undefined && entry.profile !== profile) continue;
      this.evict(key);
    }
  }

  /** Evict all cached clients and clear timers (server shutdown). */
  clear(): void {
    this.close();
  }

  private refresh(key: string, entry: CacheEntry): void {
    clearTimeout(entry.timer);
    this.entries.delete(key);
    entry.timer = this.armTimer(key);
    this.entries.set(key, entry);
  }

  private armTimer(key: string): NodeJS.Timeout {
    const timer = setTimeout(() => this.evict(key), this.idleMs);
    timer.unref?.();
    return timer;
  }

  private evict(key: string): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.entries.delete(key);
  }
}
