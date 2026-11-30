/**
 * Memory Knowledge Graph — the LLM-less fallback extractor (#906). It names two
 * kinds of thing only: code identifiers, and entities somebody already stated.
 * Reading every capitalised word as an entity filled graphs with "After",
 * "All" and "Never". Split out of memory-kg.ts, which re-exports it.
 */

import { redactSecrets } from '../utils/redaction.js';
import { mergeKey } from './entity-name-key.js';
import type { KgEdgeInput, KgNodeInput, KgScope } from './memory-kg-model.js';
import { canonicalName, kgNamespaces, normalizeName, typeBucket } from './memory-kg-model.js';
import { scanNamespace } from './memory-kg-scan.js';

/** A name the extractor may reuse. */
export interface KgKnownName {
  name: string;
  /** More than one entity bears it: the extractor cannot say which is meant. */
  ambiguous?: boolean;
}

/** Names of the entities an `asserted` claim stands behind. Guesses are left
 *  out, so an earlier extraction cannot teach itself its own mistakes; rules
 *  and session rows are not entity names. */
export async function kgKnownNames(options?: {
  dbPath?: string;
  scope?: KgScope;
}): Promise<KgKnownName[]> {
  const found = new Map<string, { name: string; types: Set<string>; asserted: boolean }>();
  await scanNamespace(kgNamespaces(options?.scope).nodes, options?.dbPath, (page) => {
    for (const e of page) {
      const md = (e.metadata ?? {}) as Record<string, unknown>;
      const name = typeof md.name === 'string' ? md.name.trim() : '';
      const type = typeBucket(typeof md.type === 'string' ? md.type : '');
      if (name.length < 3 || name.length > 200) continue;
      if (md.node_set === 'rules' || type === 'rule' || type === 'session') continue;
      const key = canonicalName(name);
      const slot = found.get(key) ?? { name, types: new Set<string>(), asserted: false };
      slot.types.add(type);
      if (md.method === 'asserted') {
        slot.asserted = true;
        slot.name = name;
      }
      found.set(key, slot);
    }
  });
  return [...found.values()]
    .filter((s) => s.asserted)
    .map((s) => ({ name: s.name, ...(s.types.size > 1 ? { ambiguous: true } : {}) }));
}

const URL_RE = /\b[a-z][\w+.-]*:\/\/[^\s`]+/gi;
const BACKTICKED_RE = /`([^`\n]{2,80})`/g;
const TOKEN_RE = /(?:\.{1,2}\/|\/|\.)?[@A-Za-z0-9_$][\w$@./-]*(?:\(\))?/g;
const FILE_RE =
  /[\w-]\.(?:[cm]?[jt]sx?|json|jsonl|md|py|go|rs|java|kt|cpp|hpp|cs|rb|swift|php|sh|ya?ml|toml|sql|html|css|txt|lock|db|sqlite|csv|xml|ini|conf|dart|vue|scala|lua|zig|ps1|exs?)$/i;

/** Whether `token` is shaped like a code identifier. Inside backticks the
 *  author already marked it as code, so a few more shapes count. A single plain
 *  word never does, backticked or not. */
function isIdentifier(token: string, backticked: boolean): boolean {
  if (token.length < 3 || !/^[\w$@./#:()-]+$/.test(token) || !/[A-Za-z]/.test(token)) return false;
  const name = token.replace(/\(\)$/, '');
  if (/^[^@/]+@/.test(name)) return false; // an address, or `package@version`
  if (
    name !== token || // a call
    FILE_RE.test(name) ||
    /[A-Za-z0-9]_[A-Za-z0-9]/.test(name) || // snake_case, CONSTANT_CASE
    /^[a-z][a-z0-9]*[A-Z]/.test(name) || // camelCase
    /^(?:[A-Z][a-z0-9]+){2,}$/.test(name) || // PascalCase
    (name.match(/\//g)?.length ?? 0) > 1
  )
    return true;
  return (
    backticked &&
    (/^[\w.@-]+\/[\w.-]+$/.test(name) || // src/memory, @scope/package
      /^[A-Za-z_$][\w$]*(?:[.#:-]+[A-Za-z_$][\w$]*)+$/.test(name)) // a.b, A#b, a-b
  );
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Where `name` stands in `sentence` as a whole word (case-sensitive), or -1. */
function wordIndex(sentence: string, name: string): number {
  if (!sentence.includes(name)) return -1;
  // A name glued to more of a word or path ("billing" in "billing/x.ts") is not it.
  const bounded = `(?<![\\p{L}\\p{N}_]|[\\p{L}\\p{N}_][./-])${escapeRe(name)}(?![\\p{L}\\p{N}_]|[./-][\\p{L}\\p{N}_])`;
  return sentence.search(new RegExp(bounded, 'u'));
}

/** Names in one sentence, in order of appearance. */
function namesIn(
  sentence: string,
  byKey: Map<string, KgKnownName>,
  known: KgKnownName[],
): { name: string; known: boolean }[] {
  const hits: { at: number; name: string; known: boolean }[] = [];
  const take = (token: string, at: number, backticked: boolean) => {
    const trimmed = token.replace(/[./:-]+$/, '');
    if (!isIdentifier(trimmed, backticked)) return;
    const name = trimmed.replace(/\(\)$/, '');
    const entry = byKey.get(mergeKey(name));
    if (!entry) hits.push({ at, name, known: false });
    else if (!entry.ambiguous) hits.push({ at, name: entry.name, known: true });
  };
  // URLs and backticked spans are blanked, keeping every later position.
  const blank = (s: string) => ' '.repeat(s.length);
  let plain = sentence.replace(URL_RE, blank);
  for (const m of plain.matchAll(BACKTICKED_RE)) take(m[1].trim(), m.index, true);
  plain = plain.replace(BACKTICKED_RE, blank);
  for (const m of plain.matchAll(TOKEN_RE)) take(m[0], m.index, false);
  for (const { name, ambiguous } of known) {
    const at = ambiguous ? -1 : wordIndex(sentence, name);
    if (at >= 0) hits.push({ at, name, known: true });
  }
  const seen = new Map<string, { name: string; known: boolean }>();
  for (const hit of hits.sort((a, b) => a.at - b.at)) {
    if (!seen.has(normalizeName(hit.name))) seen.set(normalizeName(hit.name), hit);
  }
  return [...seen.values()];
}

/** Regex extraction for when no LLM is in the loop: code identifiers and known
 *  names become entities, sentence co-occurrence becomes `mentioned_with`
 *  edges. Lower-trust by design — real entity/relation quality comes from the
 *  LLM path (memory_kg_ingest called by the live agent, or the org
 *  coordinator's org_learn tool).
 *
 *  A known entity is referred to by name only: no type and no description, so a
 *  guess neither retypes nor rewords what was stated.
 *
 *  Callers MUST ingest this with `method: 'heuristic'`. "Lower-trust by design"
 *  was true and unenforced: nothing downstream could tell these edges from
 *  facts an agent stated, so ranking treated them identically. */
export function heuristicExtract(
  text: string,
  opts?: { known?: KgKnownName[] },
): { nodes: KgNodeInput[]; edges: KgEdgeInput[] } {
  const nodes = new Map<string, KgNodeInput>();
  const edges: KgEdgeInput[] = [];
  const known = opts?.known ?? [];
  // Spelling variants ("retry_charge" for "retryCharge") find the known entity.
  const byKey = new Map<string, KgKnownName>();
  for (const k of known) {
    const key = mergeKey(k.name);
    byKey.set(key, byKey.has(key) ? { ...k, ambiguous: true } : k);
  }

  // Redacted first: a pasted token is shaped like an identifier.
  const sentences = redactSecrets(String(text || '').slice(0, 50_000))
    .split(/(?<=[.!?])\s+|\n+/)
    .slice(0, 400);
  for (const sentence of sentences) {
    const found = namesIn(sentence, byKey, known).slice(0, 8);
    const description = sentence.trim().slice(0, 300);
    const inputs = found.map(({ name, known: isKnown }) => {
      const key = normalizeName(name);
      let node = nodes.get(key);
      if (!node) {
        node = isKnown
          ? { name, type: 'entity', description: '' }
          : { name, type: 'CodeElement', description };
        nodes.set(key, node);
      }
      return node;
    });
    // `mentioned_with`, not `relates_to`: all this observed is two names in one
    // sentence. `relates_to` reads as an asserted relation, and a reader cannot
    // tell one that an agent stated from one this regex inferred.
    for (let i = 1; i < inputs.length && i < 4; i++) {
      edges.push({
        source: inputs[0].name,
        target: inputs[i].name,
        sourceType: inputs[0].type,
        targetType: inputs[i].type,
        relation: 'mentioned_with',
        description,
      });
    }
  }

  return { nodes: [...nodes.values()].slice(0, 100), edges: edges.slice(0, 200) };
}
