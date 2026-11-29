/** Call edges: how call sites are found (#874) and how their imports resolve (#875). */

import type { Corpus, Ref } from './corpus.js';
import type { GateCase, KnownIssue, Verdict } from './gate.js';

const core = (name: string): string => `packages/core/src/${name}.ts`;
const IMPL = core('impl');
const WEB = 'apps/web/src/main.ts';

const describeRef = (ref: Ref): string => `${ref.file.split('/').pop()}:${ref.name ?? '*'}`;

function edgeCase(
  id: string,
  from: Required<Ref>,
  to: Ref,
  options: { relation?: string; knownFailure?: KnownIssue } = {},
): GateCase<Corpus> {
  const relation = options.relation ?? 'CALLS';
  return {
    id,
    wants: `${relation} ${describeRef(from)} -> ${describeRef(to)}`,
    knownFailure: options.knownFailure,
    check(corpus): Verdict {
      const found = corpus.edges(relation, from, to).length;
      return { holds: found > 0, observed: `${found} edge(s)` };
    },
  };
}

const call = (file: string, name: string) => ({ file, name });

/** Calls the graph resolves today; losing one is a regression. */
const resolved: GateCase<Corpus>[] = [
  edgeCase(
    'calls/imported-function',
    call(core('consumer'), 'showWidget'),
    call(core('widget'), 'renderLabel'),
  ),
  edgeCase(
    'calls/constructor',
    call(core('consumer'), 'showWidget'),
    call(core('widget'), 'Widget'),
  ),
  edgeCase(
    'calls/constructed-receiver',
    call(core('consumer'), 'showWidget'),
    call(core('widget'), 'render'),
  ),
  edgeCase(
    'calls/same-file',
    call(core('consumer'), 'showDashboard'),
    call(core('consumer'), 'showWidget'),
  ),
  edgeCase(
    'calls/this-receiver',
    call(core('widget'), 'render'),
    call(core('widget'), 'decorate'),
  ),
  edgeCase(
    'calls/typed-receiver',
    call(core('outbox'), 'deliver'),
    call(core('mailbox'), 'push'),
  ),
  edgeCase(
    'calls/namespace-import',
    call(core('namespace-caller'), 'callThroughNamespace'),
    call(IMPL, 'viaNamespace'),
  ),
  edgeCase(
    'calls/workspace-package-entry',
    call(WEB, 'boot'),
    call('packages/core/src/index.ts', 'openAccount'),
  ),
];

const extraction: GateCase<Corpus>[] = [
  {
    id: 'calls/comment-and-string',
    wants: 'a call written in a comment or a string yields no CALLS edge',
    knownFailure: 874,
    check(corpus) {
      const from = core('mentions');
      const found = ['describeNamespace', undefined].flatMap((name) =>
        corpus.edges('CALLS', { file: from, name }, call(IMPL, 'viaNamespace')),
      );
      return { holds: found.length === 0, observed: `${found.length} edge(s)` };
    },
  },
  edgeCase(
    'calls/after-less-than-first',
    call(core('generic-gap'), 'afterComparison'),
    call(IMPL, 'viaNamespace'),
    { knownFailure: 874 },
  ),
  edgeCase(
    'calls/after-less-than-second',
    call(core('generic-gap'), 'afterComparison'),
    call(IMPL, 'viaDynamic'),
    { knownFailure: 874 },
  ),
  {
    id: 'calls/no-site-from-comparison',
    wants: '`if (n < 1) .. () => (` is not read as a call of `n`',
    knownFailure: 874,
    check(corpus) {
      const file = core('generic-gap');
      const found = corpus.edges('CALLS', call(file, 'afterComparison'), call(file, 'n'));
      return { holds: found.length === 0, observed: `${found.length} edge(s) to n` };
    },
  },
  {
    id: 'calls/unrelated-receiver',
    wants: '`array.push()` in a file importing Mailbox yields no EXTRACTED edge to Mailbox.push',
    knownFailure: 874,
    check(corpus) {
      const found = corpus.edges(
        'CALLS',
        call(core('outbox'), 'collectLines'),
        call(core('mailbox'), 'push'),
      );
      const extracted = found.filter((e) => e.confidence === 'EXTRACTED').length;
      return { holds: extracted === 0, observed: `${extracted} EXTRACTED edge(s)` };
    },
  },
];

const imports: GateCase<Corpus>[] = [
  edgeCase(
    'imports/named-reexport',
    call(core('barrel-caller'), 'callThroughBarrel'),
    call(IMPL, 'viaBarrel'),
    { knownFailure: 875 },
  ),
  edgeCase(
    'imports/star-reexport',
    call(core('star-caller'), 'callThroughStar'),
    call(IMPL, 'viaStar'),
    { knownFailure: 875 },
  ),
  edgeCase(
    'imports/renamed-binding',
    call(core('alias-caller'), 'callThroughAlias'),
    call(IMPL, 'viaAlias'),
    { knownFailure: 875 },
  ),
  edgeCase(
    'imports/default-import',
    call(core('default-caller'), 'callDefaultImport'),
    call(IMPL, 'viaDefault'),
    { knownFailure: 875 },
  ),
  edgeCase(
    'imports/dynamic-destructured',
    call(core('dynamic-caller'), 'callDestructuredImport'),
    call(IMPL, 'viaDynamic'),
    { knownFailure: 875 },
  ),
  edgeCase(
    'imports/dynamic-member',
    call(core('dynamic-caller'), 'callImportMember'),
    call(IMPL, 'viaDynamicMember'),
    { knownFailure: 875 },
  ),
  edgeCase(
    'imports/cross-package-named-reexport',
    call(WEB, 'boot'),
    call(core('money'), 'formatMoney'),
    { knownFailure: 875 },
  ),
  edgeCase(
    'imports/cross-package-star-reexport',
    call(WEB, 'boot'),
    call(core('ledger'), 'postEntry'),
    { knownFailure: 875 },
  ),
  edgeCase(
    'imports/package-exports-call',
    call(WEB, 'boot'),
    call('packages/lib/lib/main.ts', 'greet'),
    { knownFailure: 875 },
  ),
  {
    id: 'imports/package-exports-import',
    wants: 'IMPORTS apps/web main.ts -> a package entry named by `exports`',
    knownFailure: 875,
    check(corpus) {
      const found = corpus.edges('IMPORTS', { file: WEB }, { file: 'packages/lib/lib/main.ts' });
      return { holds: found.length > 0, observed: `${found.length} edge(s)` };
    },
  },
  edgeCase(
    'imports/tsconfig-paths',
    call(WEB, 'boot'),
    call('apps/web/src/util.ts', 'debounce'),
    { knownFailure: 875 },
  ),
];

export const callCases: GateCase<Corpus>[] = [...resolved, ...extraction, ...imports];
