/**
 * The queries and their splits.
 *
 * Gold questions come from `eval/gold.json` and `eval/gold-cross.json`. The
 * `docstring` splits are made here for statistical power: a function's own
 * leading comment is removed from a second copy of the corpus, and its first
 * sentence becomes the question that should find the function.
 */

import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type Database from 'better-sqlite3';
import { extractLeadingComment, splitWords } from '../../src/pipeline/phases/summaries.js';
import type { EvalCase } from '../../src/search/eval.js';
import { TEST_PATH } from '../../src/search/hybrid-query.js';

/** `tools` is the audit corpus built with tool assets (Agent and Skill nodes). */
export type CorpusName = 'audit' | 'stripped' | 'tools';
/** `agents`: the agent questions again, on the `tools` corpus (held out). */
export type Split = 'dev' | 'test' | 'agents';

export interface Query extends EvalCase {
  id: string;
  /** What the report groups by. */
  group: string;
  split: Split;
  corpus: CorpusName;
  /** Docstring queries expect exactly this node. */
  nodeId?: string;
}

const PACKAGE = fileURLToPath(new URL('../..', import.meta.url));

const gold = (file: string): EvalCase[] =>
  JSON.parse(readFileSync(join(PACKAGE, 'eval', file), 'utf8')) as EvalCase[];

/** `natural` is the split #886 developed on; everything else is held out. */
export function goldQueries(): Query[] {
  const groups: Record<string, [string, Split]> = {
    natural: ['natural', 'dev'],
    'natural-heldout': ['natural', 'test'],
    agent: ['agent', 'test'],
    plain: ['cross-plain', 'test'],
    exact: ['exact', 'test'],
    'cross-package': ['cross-exact', 'test'],
    ambiguous: ['ambiguous', 'test'],
    doc: ['doc', 'test'],
  };
  return [...gold('gold.json'), ...gold('gold-cross.json')].map((c, i) => {
    const [group, split] = groups[c.kind!];
    return { ...c, id: `gold-${i}`, group, split, corpus: 'audit' };
  });
}

/**
 * A default build has no Agent or Skill nodes, so the gold agent questions
 * cannot be answered on the audit corpus; here they are asked where they can be.
 */
export const agentQueries = (): Query[] =>
  goldQueries()
    .filter((q) => q.group === 'agent')
    .map((q) => ({
      ...q,
      id: `${q.id}-tools`,
      group: 'agent-tools',
      split: 'agents',
      corpus: 'tools',
    }));

/** `Map.groupBy`,which this package's TypeScript library does not declare. */
export function groupBy<T>(items: Iterable<T>, key: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const k = key(item);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k)!.push(item);
  }
  return groups;
}

const sha = (s: string): string => createHash('sha1').update(s).digest('hex');
const DOCSTRING_TARGETS = 300;

export interface Target {
  nodeId: string;
  file: string;
  startLine: number;
  query: string;
}

/** The comment's first sentence, if it reads as a description of at least six words. */
function firstSentence(comment: string): string | null {
  const sentence = comment.split(/(?<=[.!?:])\s+(?=[A-Z])/)[0].replace(/[.:]+$/, '');
  const words = sentence.split(/\s+/).filter((w) => /[a-z]{2,}/i.test(w));
  return words.length >= 6 && words.length <= 40 ? sentence : null;
}

/**
 * Functions, methods and classes of the packages' sources with a descriptive
 * comment that does not spell their name, chosen by a hash of their id.
 */
export function docstringTargets(db: Database.Database, root: string): Target[] {
  const rows = db
    .prepare(
      `SELECT id, name, file_path file, start_line startLine, end_line endLine FROM nodes
       WHERE label IN ('Function', 'Method', 'Class') AND file_path LIKE 'packages/%/src/%'
       AND start_line IS NOT NULL AND end_line - start_line >= 4`,
    )
    .all() as { id: string; name: string; file: string; startLine: number }[];
  const files = new Map<string, string[]>();
  const linesOf = (file: string) => {
    if (!files.has(file)) files.set(file, readFileSync(join(root, file), 'utf8').split('\n'));
    return files.get(file)!;
  };
  const found: Target[] = [];
  for (const r of rows) {
    if (TEST_PATH.test(r.file) || !/\.[cm]?[jt]sx?$/.test(basename(r.file))) continue;
    const sentence = firstSentence(extractLeadingComment(linesOf(r.file), r.startLine));
    if (!sentence) continue;
    const plain = sentence.toLowerCase();
    if (plain.includes(r.name.toLowerCase()) || plain.includes(splitWords(r.name).toLowerCase()))
      continue;
    found.push({ nodeId: r.id, file: r.file, startLine: r.startLine, query: sentence });
  }
  // A sentence two targets share names neither of them.
  const uses = groupBy(found, (t) => t.query.toLowerCase());
  return found
    .filter((t) => uses.get(t.query.toLowerCase())!.length === 1)
    .sort((a, b) => sha(a.nodeId).localeCompare(sha(b.nodeId)))
    .slice(0, DOCSTRING_TARGETS);
}

const COMMENT = /^\s*(\/\/|\/\*|\*)/;
const DECORATOR = /^\s*@/;

/** Blanks (so that no line moves) the comment block above each target. Returns the lines blanked. */
export function stripComments(root: string, targets: Target[]): number {
  let blanked = 0;
  for (const [file, list] of groupBy(targets, (t) => t.file)) {
    const path = join(root, file);
    const lines = readFileSync(path, 'utf8').split('\n');
    for (const t of list) {
      let i = t.startLine - 2;
      while (i >= 0 && DECORATOR.test(lines[i])) i--;
      while (i >= 0 && COMMENT.test(lines[i])) {
        lines[i--] = '';
        blanked++;
      }
    }
    writeFileSync(path, lines.join('\n'));
  }
  return blanked;
}

/** Even places of the hash order are dev, odd places test. */
export const docstringQueries = (targets: Target[]): Query[] =>
  targets.map((t, i) => ({
    id: `doc-${i}`,
    group: 'docstring',
    split: i % 2 === 0 ? 'dev' : 'test',
    corpus: 'stripped',
    query: t.query,
    expect: [],
    nodeId: t.nodeId,
  }));
