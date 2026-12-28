/**
 * Memory Bridge — the write path: bridgeStoreEntry (upsert identity,
 * compare-and-swap), bridgeStoreByText (unkeyed text, merged only when
 * identical) and the usage-recording helper shared with the feedback loop.
 * Split out of memory-bridge.ts, which re-exports the public symbols.
 */

import type { MemoryEntry } from '@monoes/memory';
import {
  _embedder,
  embedDocument,
  flushBackend,
  getBackend,
  noteStoreError,
} from './memory-bridge-backend.js';
import {
  activeBridgeEmbeddingSpec,
  BRIDGE_MAX_KEY_LEN,
  BRIDGE_MAX_VALUE_LEN,
  entryWeights,
  generateId,
  logBridgeError,
  MAX_TAG_LEN,
  MAX_TAGS,
} from './memory-bridge-core.js';
import { normalizeText, textIdentity } from './text-identity.js';

// ===== Core CRUD =====

export async function bridgeStoreEntry(options: {
  key: string;
  value: string;
  namespace?: string;
  generateEmbeddingFlag?: boolean;
  tags?: string[];
  ttl?: number;
  /** Absolute expiry (epoch ms), for restoring an entry; overrides `ttl`. */
  expiresAt?: number;
  dbPath?: string;
  /** Update the entry when the key exists. Without it (and without
   *  `ifVersion`) a store only creates: an existing key fails with `exists`. */
  upsert?: boolean;
  /** Structured metadata persisted on the entry (KG nodes/edges, weights, provenance). */
  metadata?: Record<string, unknown>;
  /** Compare-and-swap guard for a read-merge-write caller (memory-kg.ts's
   *  claim-ledger merge, K5). `'absent'` requires no row to exist yet at this
   *  key; a number requires the row's CURRENT stored version to still equal
   *  it. Either way, the check and the write are one atomic SQL statement
   *  (see SqlBackend.storeIfVersion/storeIfAbsent) — a caller that read this
   *  row (or found it absent) moments ago finds out here, via `conflict`,
   *  whether a concurrent writer beat it, instead of silently overwriting (or
   *  being overwritten by) that writer's update. Omit for the plain
   *  last-write-wins upsert every other caller already relies on. */
  ifVersion?: number | 'absent';
  /** Upserts only: prepare the row (vector included) and add it here instead
   *  of writing it. `bridgeStoreBatch` writes the collected rows. */
  batch?: MemoryEntry[];
}): Promise<{
  success: boolean;
  id: string;
  embedding?: { dimensions: number; model: string };
  guarded?: boolean;
  cached?: boolean;
  attested?: boolean;
  /** True when `ifVersion` did not match the row's current state — the row
   *  changed (or was created) concurrently. `success` is false alongside this;
   *  nothing was written. The caller must re-read and retry, not treat this
   *  as a transient error. */
  conflict?: boolean;
  /** True when a plain store found the key taken; `id` and `existingContent`
   *  describe the entry that is there. Nothing was written. */
  exists?: boolean;
  existingContent?: string;
  error?: string;
} | null> {
  const backend = await getBackend(
    options.dbPath,
    options.generateEmbeddingFlag === false ? { loadEmbedder: false } : undefined,
  );
  if (!backend) return null;

  try {
    const key =
      typeof options.key === 'string' && options.key.length > BRIDGE_MAX_KEY_LEN
        ? options.key.slice(0, BRIDGE_MAX_KEY_LEN)
        : options.key;
    if (typeof options.value === 'string' && options.value.length > BRIDGE_MAX_VALUE_LEN) {
      return {
        success: false,
        id: '',
        error: `Value exceeds the ${BRIDGE_MAX_VALUE_LEN}-character cap (BRIDGE_MAX_VALUE_LEN = 16 KB); got ${options.value.length}. Split the content into smaller entries.`,
      };
    }
    const value = options.value;
    const namespace = options.namespace ?? 'default';
    const tags = Array.isArray(options.tags)
      ? // Provenance tags (`src:`, `parent:`, `url:`) carry file paths or URLs
        // that routinely exceed the general 64-char tag cap, matching
        // `SqlBackend.PROVENANCE_TAG_RE` (512 chars).
        options.tags
          .filter(
            (t) =>
              typeof t === 'string' &&
              t.length > 0 &&
              t.length <=
                (t.startsWith('src:') || t.startsWith('parent:') || t.startsWith('url:')
                  ? 512
                  : MAX_TAG_LEN),
          )
          .slice(0, MAX_TAGS)
      : [];

    const now = Date.now();

    // Upsert resolves the EXISTING identity BEFORE minting anything: a
    // re-ingest must update the row in place and keep the id the caller was
    // already handed. The old store-new-then-delete-old order silently
    // orphaned every outstanding reference — feedback against a
    // previously-returned id then matched nothing and reported
    // `success: true, applied: 0`, i.e. success while training nothing (K5).
    let existing: {
      id: string;
      createdAt: number;
      metadata?: Record<string, unknown>;
      version?: number;
      accessCount?: number;
      lastAccessedAt?: number;
    } | null = null;
    if (options.upsert) {
      try {
        existing = await backend.getByKey(namespace, key);
      } catch (e) {
        logBridgeError('bridgeStoreEntry.upsertLookup', e); /* treat as no existing entry */
      }
    }
    const id = existing?.id ?? generateId('entry');

    // A plain store creates; it never overwrites. An expired entry is gone for
    // every reader, so it frees its key.
    const createOnly = !options.upsert && options.ifVersion === undefined;
    const taken = (entry: { id: string; content: string }) => ({
      success: false,
      exists: true,
      id: entry.id,
      existingContent: entry.content,
      error: `Key "${key}" already exists in namespace "${namespace}": use --upsert to update it (upsert: true from code).`,
    });
    if (createOnly) {
      const clash = await backend.getByKey(namespace, key);
      if (clash && !(clash.expiresAt && clash.expiresAt <= now)) return taken(clash);
      if (clash) await backend.delete(clash.id);
    }

    // Generate embedding
    let embedding: Float32Array | undefined;
    let embeddingInfo: { dimensions: number; model: string } | undefined;
    const activeModel = activeBridgeEmbeddingSpec().id;

    if (options.generateEmbeddingFlag !== false && value.length > 0 && _embedder) {
      try {
        const vec = await embedDocument(value);
        if (vec) {
          embedding = vec;
          embeddingInfo = { dimensions: embedding.length, model: activeModel };
        }
      } catch (e) {
        if (process.env.DEBUG || process.env.MONOMIND_DEBUG)
          console.error(
            '[memory-bridge] embedding generation failed — storing entry without embedding:',
            e,
          );
      }
    }

    const mod = await import('@monoes/memory');
    const entry = mod.createDefaultEntry({
      key,
      content: value,
      namespace,
      tags,
      // On a revision the stored metadata merges UNDER the caller's, so
      // learned signal (feedback_weight, frequency_weight) survives while every
      // field the caller states explicitly still wins. Same merge semantics the
      // backend's own update() uses.
      metadata: existing
        ? { ...(existing.metadata ?? {}), ...(options.metadata ?? {}) }
        : options.metadata,
      expiresAt: options.expiresAt ?? (options.ttl ? now + options.ttl * 1000 : undefined),
    });
    // Override id and set embedding
    entry.id = id;
    if (embedding) {
      entry.embedding = embedding;
      entry.embeddingModel = activeModel;
    }
    if (existing) {
      // Carry the record's history forward. createdAt in particular anchors the
      // entry in the backend's `created_at DESC` ordering: a revision keeps its
      // position instead of jumping to the head of every scan.
      entry.createdAt = existing.createdAt;
      entry.updatedAt = now;
      entry.version = (existing.version ?? 1) + 1;
      entry.accessCount = existing.accessCount ?? 0;
      entry.lastAccessedAt = existing.lastAccessedAt ?? now;
    }

    if (options.batch && options.upsert && options.ifVersion === undefined) {
      options.batch.push(entry);
      return { success: true, id, embedding: embeddingInfo };
    }

    // Compare-and-swap path (K5): a caller merging onto a row it read earlier
    // (or asserting the row is still absent) asks for that check to be part of
    // the write, atomically, instead of trusting its own stale read.
    if (options.ifVersion !== undefined) {
      if (options.ifVersion === 'absent') {
        if (existing)
          return {
            success: false,
            id: existing.id,
            conflict: true,
            error: 'ifVersion=absent but entry already exists',
          };
        const created =
          typeof backend.storeIfAbsent === 'function' ? await backend.storeIfAbsent(entry) : null;
        if (created === null) {
          // Backend predates storeIfAbsent (or is a test double) — fall back to
          // the plain unconditional write rather than fail every caller.
          await backend.store(entry);
        } else if (!created) {
          return { success: false, id: '', conflict: true, error: 'entry created concurrently' };
        }
      } else {
        if (!existing)
          return { success: false, id: '', conflict: true, error: 'entry no longer exists' };
        const written =
          typeof backend.storeIfVersion === 'function'
            ? await backend.storeIfVersion(entry, options.ifVersion)
            : null;
        if (written === null) {
          await backend.store(entry);
        } else if (!written) {
          return {
            success: false,
            id,
            conflict: true,
            error: `version conflict: entry changed concurrently (expected version ${options.ifVersion})`,
          };
        }
      }
      // Not flushBackend: the sql.js fallback refuses to overwrite a file another
      // process changed, and a store that did not reach disk is not a success.
      await backend.persist?.();
      return { success: true, id, embedding: embeddingInfo };
    }

    if (createOnly && typeof backend.storeIfAbsent === 'function') {
      // Atomic against a writer that took the key since the check above.
      if (!(await backend.storeIfAbsent(entry))) {
        const winner = await backend.getByKey(namespace, key);
        if (winner) return taken(winner);
        return { success: false, id: '', error: `entry "${namespace}/${key}" was not stored` };
      }
    } else {
      // store() is INSERT OR REPLACE keyed on id, so reusing the existing id
      // rewrites that row in place — there is no old row left to delete, and no
      // window in which a failed store leaves the previous data destroyed.
      await backend.store(entry);
    }
    await backend.persist?.();

    return { success: true, id, embedding: embeddingInfo };
  } catch (err: unknown) {
    logBridgeError('bridgeStoreEntry', err);
    const message = err instanceof Error ? err.message : String(err);
    return { success: false, id: '', error: noteStoreError(options.dbPath, err) ?? message };
  }
}

/** Write the rows collected through `batch` in one transaction and one flush.
 *  Returns the rows that were not stored. */
export async function bridgeStoreBatch(
  entries: MemoryEntry[],
  dbPath?: string,
): Promise<Array<{ key: string; error: string }>> {
  const refused = (entry: MemoryEntry, err: unknown) => {
    logBridgeError('bridgeStoreBatch', err);
    const message = err instanceof Error ? err.message : String(err);
    return { key: entry.key, error: noteStoreError(dbPath, err) ?? message };
  };
  const backend = await getBackend(dbPath);
  if (!backend) return entries.map((e) => refused(e, 'memory bridge unavailable'));

  const failed: Array<{ key: string; error: string }> = [];
  try {
    await backend.bulkInsert(entries);
  } catch {
    // One refused row rolls them all back: store them one by one, so that the
    // others stay and the refused one is named.
    for (const entry of entries) {
      try {
        await backend.store(entry);
      } catch (e) {
        failed.push(refused(entry, e));
      }
    }
  }
  try {
    await backend.persist?.();
  } catch (e) {
    return entries.map((entry) => refused(entry, e));
  }
  return failed;
}

/** Store text under a key the caller did not choose (`keyPrefix` + a digest of
 *  the normalised text). It is dropped only when that entry already holds the
 *  identical text, and the drop is reported with the surviving text. Similar
 *  texts are always both kept. */
export async function bridgeStoreByText(
  options: Omit<Parameters<typeof bridgeStoreEntry>[0], 'key' | 'upsert' | 'ifVersion'> & {
    keyPrefix: string;
    /** The text that gives the entry its identity. */
    text: string;
    /** That text, read back from a stored value (default: the value itself). */
    textOf?: (content: string) => string;
  },
): Promise<
  | (NonNullable<Awaited<ReturnType<typeof bridgeStoreEntry>>> & {
      key: string;
      /** True when nothing was written because `survivingText` already says it. */
      duplicate?: boolean;
      survivingText?: string;
    })
  | null
> {
  const { keyPrefix, text, textOf = (content: string) => content, ...entry } = options;
  const key = `${keyPrefix}${textIdentity(text)}`;
  const res = await bridgeStoreEntry({ ...entry, key, ifVersion: 'absent' });
  if (!res) return null;
  if (!res.conflict) return { ...res, key };

  const backend = await getBackend(entry.dbPath);
  const survivor = await backend?.getByKey(entry.namespace ?? 'default', key);
  const survivingText = survivor ? textOf(survivor.content) : undefined;
  if (survivingText !== undefined && normalizeText(survivingText) === normalizeText(text)) {
    // Asserting the same text again is a usage signal: reinforce the survivor.
    await recordUsageOnBackend(backend, [survivor.id]);
    await flushBackend(backend);
    return { success: true, id: survivor.id, key, duplicate: true, survivingText };
  }
  // The entry under this key was since edited to say something else: keep both.
  const freshKey = generateId(key);
  const stored = await bridgeStoreEntry({ ...entry, key: freshKey });
  return stored ? { ...stored, key: freshKey } : null;
}

/** Ids a usage/feedback pass could not train, with why — so `updated: 0` and
 *  `applied: 0` are never a silent success. `not_found` means the id resolved
 *  to no entry (deleted, or orphaned by an older re-ingest); `error` means the
 *  entry existed but could not be updated. */
export type SkippedEntry = { id: string; reason: 'not_found' | 'error' };

export async function recordUsageOnBackend(
  backend: any,
  entryIds: string[],
): Promise<{ updated: number; skipped: SkippedEntry[] }> {
  let updated = 0;
  const skipped: SkippedEntry[] = [];
  for (const id of entryIds) {
    if (typeof id !== 'string' || !id) continue;
    try {
      const entry = await backend.get(id);
      if (!entry) {
        skipped.push({ id, reason: 'not_found' });
        continue;
      }
      const { frequency } = entryWeights(entry.metadata);
      await backend.update(id, {
        metadata: { frequency_weight: frequency + 1 },
        lastAccessedAt: Date.now(),
      });
      updated++;
    } catch (e) {
      logBridgeError('recordUsageOnBackend.entryUpdate', e);
      skipped.push({ id, reason: 'error' });
    }
  }
  return { updated, skipped };
}
