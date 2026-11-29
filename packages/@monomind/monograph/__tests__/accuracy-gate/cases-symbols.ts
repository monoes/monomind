/** Symbol nodes (#876), heritage and types (#877), and finding code by its body (#886). */

import { evaluateRetrieval } from '../../src/search/eval.js';
import type { Corpus } from './corpus.js';
import type { GateCase, KnownIssue } from './gate.js';
import { retrievalCases } from './retrieval.js';

const core = (name: string): string => `packages/core/src/${name}.ts`;
const SHAPES = core('shapes');
const LINES = core('lines');

/** 1-based line of the first source line declaring `name`. */
function declaredAt(corpus: Corpus, file: string, name: string): number {
  const declaration = new RegExp(`(?:const|function|class)\\s+${name}\\b`);
  return corpus.source(file).split('\n').findIndex((l) => declaration.test(l)) + 1;
}

function lineCase(
  id: string,
  file: string,
  names: string[],
  knownFailure?: KnownIssue,
): GateCase<Corpus> {
  return {
    id,
    wants: `every node of ${names.join(', ')} starts on its declaring line`,
    knownFailure,
    check(corpus) {
      const seen = names.map((name) => {
        const lines = corpus.nodes(file, name).map((n) => n.start_line);
        const want = declaredAt(corpus, file, name);
        return {
          holds: lines.length > 0 && lines.every((l) => l === want),
          text: `${name} at ${lines.join('/') || 'nothing'} (declared ${want})`,
        };
      });
      return { holds: seen.every((s) => s.holds), observed: seen.map((s) => s.text).join('; ') };
    },
  };
}

const symbols: GateCase<Corpus>[] = [
  lineCase('symbols/function-lines', core('widget'), ['renderLabel', 'Widget']),
  lineCase(
    'symbols/lines-after-multiline-text',
    LINES,
    ['banner', 'exportedArrow', 'SCOPE_LABELS'],
    876,
  ),
  {
    id: 'symbols/one-node-per-binding',
    wants: 'an arrow function bound to a const is one node',
    knownFailure: 876,
    check(corpus) {
      const labels = corpus.nodes(LINES, 'exportedArrow').map((n) => n.label);
      return { holds: labels.length === 1, observed: labels.join(', ') || 'none' };
    },
  },
  {
    id: 'symbols/exported-arrow',
    wants: '`export const f = () => ..` is exported on every node it has',
    knownFailure: 876,
    check(corpus) {
      const flags = corpus.nodes(LINES, 'exportedArrow').map((n) => n.is_exported);
      return {
        holds: flags.length > 0 && flags.every((f) => f === 1),
        observed: `is_exported ${flags.join('/')}`,
      };
    },
  },
];

function nodeCase(id: string, name: string, knownFailure: KnownIssue): GateCase<Corpus> {
  return {
    id,
    wants: `${name} of shapes.ts has a node`,
    knownFailure,
    check(corpus) {
      const found = corpus.nodes(SHAPES, name);
      return { holds: found.length > 0, observed: `${found.length} node(s)` };
    },
  };
}

function heritageCase(id: string, relation: string, target: string): GateCase<Corpus> {
  return {
    id,
    wants: `${relation} Impl -> ${target}`,
    knownFailure: 877,
    check(corpus) {
      const found = corpus.edges(
        relation,
        { file: SHAPES, name: 'Impl' },
        { file: SHAPES, name: target },
      ).length;
      return { holds: found > 0, observed: `${found} edge(s)` };
    },
  };
}

const heritage: GateCase<Corpus>[] = [
  nodeCase('types/abstract-class', 'Base', 877),
  nodeCase('types/class-field-arrow', 'handler', 877),
  heritageCase('types/extends', 'EXTENDS', 'Base'),
  heritageCase('types/implements', 'IMPLEMENTS', 'Runner'),
  {
    id: 'types/impact-of-interface',
    wants: 'impact of an implemented and used interface is not empty',
    knownFailure: 877,
    check(corpus) {
      const result = corpus.impact(SHAPES, 'Runner');
      const count = result.directCallers.length;
      return { holds: count > 0, observed: `${result.riskLevel}, ${count} direct caller(s)` };
    },
  },
];

const search: GateCase<Corpus>[] = retrievalCases.map(({ id, knownFailure, ...evalCase }) => ({
  id,
  wants: `"${evalCase.query}" finds ${evalCase.expect.join(' or ')} in the top 5`,
  knownFailure,
  async check(corpus) {
    const report = await evaluateRetrieval(corpus.db, [evalCase], { k: 5, embedder: null });
    const rank = report.results[0]!.rank;
    return { holds: rank !== null, observed: rank === null ? 'not found' : `rank ${rank}` };
  },
}));

export const symbolCases: GateCase<Corpus>[] = [...symbols, ...heritage, ...search];
