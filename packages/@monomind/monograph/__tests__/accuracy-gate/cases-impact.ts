/** Impact answers and test selection: what an agent is told a change would break (#875). */

import type { Corpus } from './corpus.js';
import type { GateCase, KnownIssue } from './gate.js';

const core = (name: string): string => `packages/core/src/${name}.ts`;
const test = (name: string): string => `packages/core/__tests__/${name}.test.ts`;

/** `impact(file#name)` lists each of `callers` as a caller, direct or transitive. */
function callersCase(
  id: string,
  file: string,
  name: string,
  callers: string[],
  knownFailure?: KnownIssue,
): GateCase<Corpus> {
  return {
    id,
    wants: `impact ${name} lists the callers ${callers.join(', ')}`,
    knownFailure,
    check(corpus) {
      const result = corpus.impact(file, name);
      const listed = [
        ...result.directCallers,
        ...result.transitiveCallers.flatMap((group) => group.nodes),
      ].map((n) => n.name);
      return {
        holds: callers.every((c) => listed.includes(c)),
        observed: `${result.riskLevel}, callers: ${[...new Set(listed)].join(', ') || 'none'}`,
      };
    },
  };
}

/** `impact(file#name)` names `testFile` among the tests to run. */
function testsToRunCase(
  id: string,
  file: string,
  name: string,
  testFile: string,
  knownFailure?: KnownIssue,
): GateCase<Corpus> {
  return {
    id,
    wants: `impact ${name} says to run ${testFile.split('/').pop()}`,
    knownFailure,
    check(corpus) {
      const { affectedTests } = corpus.impact(file, name);
      return {
        holds: affectedTests.includes(testFile),
        observed: affectedTests.join(', ') || 'no tests',
      };
    },
  };
}

function testsEdgeCase(
  id: string,
  testFile: string,
  target: string,
  knownFailure?: KnownIssue,
): GateCase<Corpus> {
  return {
    id,
    wants: `TESTS ${testFile.split('/').pop()} -> ${target.split('/').pop()}`,
    knownFailure,
    check(corpus) {
      const found = corpus.edges('TESTS', { file: testFile }, { file: target }).length;
      return { holds: found > 0, observed: `${found} edge(s)` };
    },
  };
}

export const impactCases: GateCase<Corpus>[] = [
  callersCase('impact/direct-and-transitive', core('widget'), 'renderLabel', [
    'showWidget',
    'render',
    'showDashboard',
  ]),
  callersCase('impact/cross-package-entry', 'packages/core/src/index.ts', 'openAccount', ['boot']),
  callersCase(
    'impact/dynamic-import-caller',
    core('impl'),
    'viaDynamic',
    ['callDestructuredImport'],
    875,
  ),
  callersCase(
    'impact/reexport-shim-caller',
    core('impl'),
    'viaBarrel',
    ['callThroughBarrel'],
    875,
  ),
  callersCase('impact/cross-package-reexport', core('money'), 'formatMoney', ['boot'], 875),
  testsToRunCase('tests/static-import', core('widget'), 'renderLabel', test('widget')),
  testsEdgeCase('tests/static-edge', test('star'), core('star')),
  testsToRunCase('tests/through-star-reexport', core('impl'), 'viaStar', test('star'), 875),
  testsEdgeCase('tests/dynamic-import-edge', test('dynamic'), core('impl'), 875),
  testsToRunCase('tests/dynamic-import', core('impl'), 'viaDynamic', test('dynamic'), 875),
  testsEdgeCase('tests/vi-mock-edge', test('mocked'), core('money'), 875),
];
