/** Retrieval questions about the corpus: exact, plain-language and cross-package. */

import type { EvalCase } from '../../src/search/eval.js';
import type { KnownIssue } from './gate.js';

export const retrievalCases: (EvalCase & { id: string; knownFailure?: KnownIssue })[] = [
  { id: 'search/exact-name', kind: 'exact', query: 'renderLabel', expect: ['renderLabel'] },
  {
    id: 'search/exact-name-in-package-entry',
    kind: 'cross-package',
    query: 'openAccount',
    expect: ['openAccount'],
  },
  {
    id: 'search/exact-name-behind-reexport',
    kind: 'cross-package',
    query: 'formatMoney',
    expect: ['formatMoney'],
  },
  {
    id: 'search/exact-name-in-exports-package',
    kind: 'cross-package',
    query: 'greet',
    expect: ['greet'],
  },
  {
    id: 'search/plain-by-comment',
    kind: 'natural',
    query: 'open a new account for an owner',
    expect: ['openAccount'],
  },
  {
    id: 'search/plain-money',
    kind: 'natural',
    query: 'format a money amount with decimals',
    expect: ['formatMoney'],
  },
  {
    id: 'search/plain-journal',
    kind: 'natural',
    query: 'append an entry to the journal',
    expect: ['postEntry'],
  },
  {
    id: 'search/plain-by-body',
    kind: 'natural',
    query: 'apply the overdraft penalty and late payment fee',
    expect: ['reconcile'],
    knownFailure: 886,
  },
];
