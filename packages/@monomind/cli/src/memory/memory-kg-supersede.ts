/**
 * Memory Knowledge Graph — supersession (#905). After an ingest has written its
 * edges, this closes the facts they replace and flags the contradictions it
 * must not settle. Deterministic, over (subject, relation, qualifier) slots:
 *
 *  - one asserted value for a declared single-valued slot closes the others;
 *    a short built-in list of relations counts as declared (`singleValued:
 *    false` opts out);
 *  - two asserted values in one call, or an inferred value against an existing
 *    one, are ambiguous: flagged for the calling agent, nothing closed;
 *  - `supersedes` / `invalidate` close the facts they name.
 *
 * Only `asserted` claims close anything. A closed fact keeps its row.
 */

import { bridgeGetEntry, bridgeStoreEntry } from './memory-bridge.js';
import type { DerivedClaims, KgExtractionMethod } from './memory-kg-claims.js';
import { applyClosure, applyContest, lastAssertedAt } from './memory-kg-claims.js';
import { onEntrySupported, readAdj, readIndexStatus } from './memory-kg-index.js';
import type { KgEdgeRef, KgNamespaces, KgSupersededFact } from './memory-kg-model.js';
import { edgeKey, legacyEdgeKey, normalizeName } from './memory-kg-model.js';
import { resolveEntity } from './memory-kg-names.js';
import { canonicalRelation, isDefaultSingleRelation } from './memory-kg-relations.js';
import type { FailureLog, ScannedEntry } from './memory-kg-scan.js';
import { MAX_FAILURES, scanNamespace, withCasRetry } from './memory-kg-scan.js';
import { declaresSingle, isContested, isCurrentFact } from './memory-kg-validity.js';

/** An edge this call wrote. */
export interface WrittenEdge {
  key: string;
  src: string;
  relation: string;
  qualifier?: string;
  /** The caller declared the relation single-valued. */
  single: boolean;
  /** The caller said the relation is multi-valued, which turns off the
   *  built-in single-valued list for this slot. */
  multi?: boolean;
  /** For messages: "source relation target". */
  label: string;
  supersedes?: KgEdgeRef[];
}

export interface SupersessionResult {
  superseded: KgSupersededFact[];
  contested: string[];
  closuresRefused: string[];
}

interface Context {
  ns: KgNamespaces;
  originRef: string;
  method: KgExtractionMethod;
  /** This call's assertion time. */
  at: number;
  dbPath: string | undefined;
  failures: FailureLog;
  result: SupersessionResult;
}

type Metadata = Record<string, unknown>;

function note(list: string[], message: string): void {
  if (list.length < MAX_FAILURES) list.push(message);
}

/** Rows recorded under different spellings of one relation share a slot. */
function slotKey(src: unknown, relation: unknown, qualifier: unknown): string {
  return JSON.stringify([src, canonicalRelation(String(relation)), qualifier ?? '']);
}

export async function applySupersession(
  options: Omit<Context, 'result'> & { written: WrittenEdge[]; invalidate: KgEdgeRef[] },
): Promise<SupersessionResult> {
  const { written, invalidate, ...rest } = options;
  const ctx: Context = {
    ...rest,
    result: { superseded: [], contested: [], closuresRefused: [] },
  };
  await closeNamedFacts(ctx, written, invalidate);
  await settleSlots(ctx, written);
  return ctx.result;
}

// ── Single-valued slots ──────────────────────────────────────────────

async function settleSlots(ctx: Context, all: WrittenEdge[]): Promise<void> {
  if (!all.length) return;
  const relations = await declaredRelations(ctx, all);
  const written = relations
    ? all.filter((w) => relations.has(canonicalRelation(w.relation)) || builtIn(w))
    : all;
  if (!written.length) return;
  const slots = new Map<string, WrittenEdge[]>();
  for (const w of written) {
    const slot = slotKey(w.src, w.relation, w.qualifier);
    slots.set(slot, [...(slots.get(slot) ?? []), w]);
  }
  const rows = await slotRows(ctx, written, slots);
  if (!rows) {
    ctx.failures.note(`${ctx.ns.edges}: unreadable, single-valued slots were not checked`);
    return;
  }
  for (const [slot, edges] of slots) {
    const members = rows.get(slot) ?? [];
    if (!members.some((r) => declaresSingle(r.metadata)) && !edges.some(builtIn)) continue;
    const byKey = new Map(edges.map((e) => [e.key, e]));
    if (ctx.method !== 'asserted') {
      // Inferred content never closes a fact; it only marks itself.
      for (const e of byKey.values()) {
        if (members.some((r) => r.key !== e.key && isCurrentFact(r.metadata)))
          await contest(ctx, e, 'is inferred and does not replace the recorded value');
      }
    } else if (byKey.size > 1) {
      for (const e of byKey.values())
        await contest(ctx, e, `is one of ${byKey.size} values asserted in this call; none closed`);
    } else {
      const winner = edges[0].key;
      // Closed members are closed again, so that withdrawing an earlier
      // replacement does not reopen a value this one also replaces. A member
      // asserted after this call began is left to the call that asserted it.
      for (const r of members) {
        if (r.key !== winner) await close(ctx, r.key, winner, true);
      }
    }
  }
}

/** A written edge of a built-in single-valued relation its caller did not opt
 *  out of. */
const builtIn = (w: WrittenEdge): boolean => !w.multi && isDefaultSingleRelation(w.relation);

const DECLARED_KEY = 'single-valued-relations';

/** The relations ever declared single-valued in this scope, after recording
 *  the ones this call declares: only their slots need reading. A prefilter,
 *  not the declaration itself, which lives on the claims (and so rolls back).
 *  Recorded BEFORE any slot is read, so a concurrent ingest that misses it
 *  wrote its edges early enough to be seen. Null when unreadable. */
async function declaredRelations(
  ctx: Context,
  written: WrittenEdge[],
): Promise<Set<string> | null> {
  const row = { key: DECLARED_KEY, namespace: ctx.ns.indexStatus, dbPath: ctx.dbPath };
  const declared =
    ctx.method === 'asserted'
      ? written.filter((w) => w.single).map((w) => canonicalRelation(w.relation))
      : [];
  let known: Set<string> | null = null;
  const res = await withCasRetry(async () => {
    const current = await bridgeGetEntry(row);
    if (!current) return null;
    const stored = current.entry?.metadata?.relations;
    known = new Set(Array.isArray(stored) ? (stored as string[]).map(canonicalRelation) : []);
    const size = known.size;
    for (const relation of declared) known.add(relation);
    if (known.size === size) return { success: true, id: current.entry?.id ?? '' };
    const version = current.entry?.version;
    return bridgeStoreEntry({
      ...row,
      value: 'kg single-valued relations',
      upsert: true,
      generateEmbeddingFlag: false,
      metadata: { relations: [...known] },
      ifVersion: current.entry ? version : 'absent',
    });
  });
  return ctx.failures.add(res, `${ctx.ns.indexStatus}/${DECLARED_KEY}`) ? null : known;
}

/** The edges of every written slot, via the derived index when it is ready and
 *  complete, else one namespace scan. Null when the namespace is unreadable. */
async function slotRows(
  ctx: Context,
  written: WrittenEdge[],
  slots: Map<string, unknown>,
): Promise<Map<string, ScannedEntry[]> | null> {
  const rows = new Map<string, ScannedEntry[]>();
  const take = (e: ScannedEntry): void => {
    const md = (e.metadata ?? {}) as Metadata;
    if (md.kg !== 'edge') return;
    const slot = slotKey(md.src, md.relation, md.qualifier);
    if (slots.has(slot)) rows.set(slot, [...(rows.get(slot) ?? []), e]);
  };
  const { ns, dbPath } = ctx;
  if ((await readIndexStatus(ns, dbPath)).state === 'ready') {
    const keys = new Set<string>();
    let complete = true;
    for (const src of new Set(written.map((w) => w.src))) {
      const adj = await readAdj(ns, src, dbPath);
      if (!adj) complete = false;
      for (const key of adj?.edgeKeys ?? []) keys.add(key);
    }
    if (complete) {
      for (const key of keys) {
        const res = await bridgeGetEntry({ key, namespace: ns.edges, dbPath });
        if (res?.found && res.entry) take(res.entry as ScannedEntry);
      }
      return rows;
    }
  }
  const covered = await scanNamespace(ns.edges, dbPath, (page) => page.forEach(take));
  return covered ? rows : null;
}

// ── Named closures (supersedes / invalidate) ─────────────────────────

async function closeNamedFacts(
  ctx: Context,
  written: WrittenEdge[],
  invalidate: KgEdgeRef[],
): Promise<void> {
  const asked = [
    ...written.flatMap((w) => (w.supersedes ?? []).map((ref) => ({ ref, by: w.key }))),
    ...invalidate.map((ref) => ({ ref, by: undefined as string | undefined })),
  ];
  const stated = new Set(written.map((w) => w.key));
  for (const { ref, by } of asked) {
    const label = `${ref?.source} ${ref?.relation} ${ref?.target}`;
    const refuse = (why: string) => note(ctx.result.closuresRefused, `${label}: ${why}`);
    if (ctx.method !== 'asserted') {
      refuse(`only asserted claims close facts (method: ${ctx.method})`);
      continue;
    }
    if (!ref?.source?.trim() || !ref.relation?.trim() || !ref.target?.trim()) {
      refuse('needs source, relation and target');
      continue;
    }
    const matches = await findFacts(ctx, ref);
    if (!matches) refuse('graph unreadable');
    else if (!matches.length) refuse('no such fact is recorded');
    else if (matches.length > 1)
      refuse(`matches ${matches.length} facts; add sourceType/targetType`);
    else if (stated.has(matches[0])) refuse('this call also asserts it; not closed');
    else await close(ctx, matches[0], by, false);
  }
}

/** Keys of the recorded edges a reference names; null when unreadable. */
async function findFacts(ctx: Context, ref: KgEdgeRef): Promise<string[] | null> {
  const ids = async (name: string, type: string | undefined): Promise<string[] | null> => {
    const r = await resolveEntity(name, type ?? 'entity', ctx.ns, ctx.dbPath);
    if (!r) return null;
    return type ? [r.id] : [r.id, ...r.candidates.map((c) => c.id)];
  };
  const sources = await ids(ref.source, ref.sourceType);
  const targets = await ids(ref.target, ref.targetType);
  if (!sources || !targets) return null;
  const found = new Set<string>();
  // The spelling as asked first, then the vocabulary's name for it.
  for (const relation of [ref.relation, canonicalRelation(ref.relation)]) {
    for (const src of sources) {
      for (const dst of targets) {
        const keys = [edgeKey(src, relation, dst, ref.qualifier)];
        if (!ref.qualifier?.trim()) keys.push(legacyEdgeKey(src, relation, dst));
        for (const key of keys) {
          const res = await bridgeGetEntry({ key, namespace: ctx.ns.edges, dbPath: ctx.dbPath });
          if (!res) return null;
          const md = res.entry?.metadata;
          if (md && md.relation === normalizeName(relation)) found.add(key);
        }
      }
    }
    if (found.size) break;
  }
  return [...found];
}

// ── Writes ───────────────────────────────────────────────────────────

async function close(
  ctx: Context,
  key: string,
  by: string | undefined,
  onlyIfOlder: boolean,
): Promise<void> {
  const written = await rewrite(ctx, key, (md) =>
    onlyIfOlder && lastAssertedAt(md) >= ctx.at
      ? null
      : applyClosure(md, ctx.originRef, ctx.at, by),
  );
  if (!written || !isCurrentFact(written.before) || ctx.result.superseded.length >= MAX_FAILURES)
    return;
  ctx.result.superseded.push({ key, fact: written.fact, ...(by ? { supersededBy: by } : {}) });
}

async function contest(ctx: Context, edge: WrittenEdge, why: string): Promise<void> {
  const written = await rewrite(ctx, edge.key, (md) => applyContest(md, ctx.originRef));
  if (!written) return;
  // An edge something stated also vouches for is not demoted by this claim.
  if (!isCurrentFact(written.after))
    note(ctx.result.closuresRefused, `${edge.label}: stays closed; it ${why}`);
  else if (isContested(written.after)) note(ctx.result.contested, `${edge.label}: ${why}`);
}

/** Re-derive one edge row under compare-and-swap. `change` returning null
 *  leaves the row alone. */
async function rewrite(
  ctx: Context,
  key: string,
  change: (md: Metadata) => DerivedClaims | null,
): Promise<{ before: Metadata; after: Metadata; fact: string } | null> {
  const { ns, dbPath } = ctx;
  let written: { before: Metadata; after: Metadata; fact: string } | null = null;
  const res = await withCasRetry(async () => {
    written = null;
    const current = await bridgeGetEntry({ key, namespace: ns.edges, dbPath });
    const entry = current?.entry;
    if (!entry) return { success: false, id: '', error: 'edge not readable' };
    const before = (entry.metadata ?? {}) as Metadata;
    const derived = change(before);
    if (!derived) return { success: true, id: entry.id };
    const after = { ...before, ...derived };
    written = { before, after, fact: entry.content };
    return bridgeStoreEntry({
      key,
      value: entry.content,
      namespace: ns.edges,
      dbPath,
      upsert: true,
      generateEmbeddingFlag: entry.hasEmbedding,
      tags: entry.tags,
      metadata: after,
      ifVersion: typeof entry.version === 'number' ? entry.version : undefined,
    });
  });
  if (ctx.failures.add(res, `edge ${key}`)) return null;
  if (written) await onEntrySupported(ns, ns.edges, key, ctx.originRef, dbPath);
  return written;
}
