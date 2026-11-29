/**
 * The larger corpus: a deterministic subset of the `doc eval` golden set. The
 * #893 gate's documents are one short chunk each, so they cannot show what a
 * chunk prefix does and hold too few questions to separate two models.
 *
 * Documents come from the git-tracked Markdown of this repository; the split of
 * each question into dev and test is the golden set's own.
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { buildCorpus, readDoc } from '../../knowledge/eval/corpus.js';
import { assignSplits, GOLDEN_SET, type Split } from '../../knowledge/eval/golden-set.js';

export interface AbQuery {
  id: string;
  query: string;
  relevant: string[];
  split: Split;
}

export interface AbCorpus {
  docs: Array<{ id: string; text: string }>;
  queries: AbQuery[];
  info: {
    commit: string;
    hash: string;
    targets: number;
    distractors: number;
    dev: number;
    test: number;
  };
}

const REPO = fileURLToPath(new URL('../../../../../../', import.meta.url));
/** The report of this measurement must not become part of what it measures. */
const OWN_REPORT = /(^|\/)knowledge-retrieval-ab-/;

const order = (ids: Iterable<string>): string[] => {
  const key = (id: string) => createHash('sha256').update(`ab-908::${id}`).digest('hex');
  return [...ids].sort((a, b) => key(a).localeCompare(key(b)));
};

export function selectCorpus(
  targets = Number(process.env.MONOMIND_AB_TARGETS ?? 150),
  distractors = Number(process.env.MONOMIND_AB_DISTRACTORS ?? 150),
): AbCorpus {
  const all = buildCorpus(REPO);
  const byId = new Map(all.docs.map((d) => [d.id, d]));
  const canonical = (id: string): string => {
    const c = all.canonicalOf.get(id);
    if (!c) throw new Error(`golden set names a document outside the corpus: ${id}`);
    return c;
  };
  const pairs = GOLDEN_SET.map((p) => ({
    ...p,
    relevant: [...new Set(p.relevant.map(canonical))],
  }));
  const named = new Set(pairs.flatMap((p) => p.relevant));
  const chosen = new Set(order(named).slice(0, targets));
  const splits = assignSplits();
  const queries = pairs
    .filter((p) => p.relevant.every((id) => chosen.has(id)))
    .map((p) => ({
      id: p.id,
      query: p.query,
      relevant: p.relevant,
      split: splits.get(p.id) as Split,
    }));
  const others = new Set(
    all.docs.map((d) => canonical(d.id)).filter((id) => !named.has(id) && !OWN_REPORT.test(id)),
  );
  const ids = [...chosen, ...order(others).slice(0, distractors)].sort();
  const docs = ids.map((id) => ({
    id,
    text: readDoc(byId.get(id) as NonNullable<ReturnType<typeof byId.get>>),
  }));
  const hash = createHash('sha256');
  for (const d of docs) hash.update(d.id).update('\0').update(d.text).update('\0');
  return {
    docs,
    queries,
    info: {
      commit: execFileSync('git', ['-C', REPO, 'rev-parse', '--short', 'HEAD'], {
        encoding: 'utf8',
      }).trim(),
      hash: hash.digest('hex').slice(0, 16),
      targets: chosen.size,
      distractors: ids.length - chosen.size,
      dev: queries.filter((q) => q.split === 'dev').length,
      test: queries.filter((q) => q.split === 'test').length,
    },
  };
}
