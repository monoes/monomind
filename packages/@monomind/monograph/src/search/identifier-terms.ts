/**
 * Identifier-aware terms for full-text search over source code (#886): every
 * identifier is kept whole (so the exact name still matches) and also split
 * into its camelCase / snake_case parts (so `overdraftPenalty` answers
 * "overdraft penalty"). The index and the query are split the same way.
 */

import { STOPWORDS } from '../storage/fts-store-terms.js';
import { contentWords } from '../storage/summary-search.js';

const IDENTIFIER = /[\p{L}\p{N}_$]+/gu;
/** Longer runs are hashes and encoded data, not names. */
const MAX_TERM_CHARS = 40;
/** Keywords that occur in nearly every body and say nothing about any of them. */
const SYNTAX = new Set(
  (
    'const let var function return await async if else this self null undefined none true ' +
    'false void readonly public private protected static def fn pub mut func elif'
  ).split(' '),
);

const isTerm = (t: string): boolean =>
  t.length > 1 && t.length <= MAX_TERM_CHARS && !/^\d+$/.test(t);

/** `getImpact` → `getimpact get impact`: the whole form first, then each part. */
function termsOf(identifier: string): string[] {
  const parts = identifier
    .replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, '$1 $2')
    .replace(/(\p{Lu}+)(\p{Lu}\p{Ll})/gu, '$1 $2')
    .toLowerCase()
    .split(/[_$\s]+/)
    .filter(Boolean);
  const all = parts.length > 1 ? [parts.join(''), ...parts] : parts;
  return all.filter(isTerm);
}

/** The text a body is indexed as. */
export function indexTerms(text: string): string {
  const out: string[] = [];
  for (const [identifier] of text.matchAll(IDENTIFIER)) {
    if (SYNTAX.has(identifier) || STOPWORDS.has(identifier.toLowerCase())) continue;
    out.push(...termsOf(identifier));
  }
  return out.join(' ');
}

/** The distinct terms of a query: its content words, plus whole and part forms of any identifier. */
export function queryBodyTerms(query: string): string[] {
  const terms = new Set<string>();
  for (const [identifier] of query.matchAll(IDENTIFIER)) {
    for (const t of termsOf(identifier)) {
      if (contentWords(t).length > 0) terms.add(t);
    }
  }
  return [...terms];
}
