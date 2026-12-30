import type {
  MonographImpactResult,
  MonographNode,
  SymbolRef,
  TestCommands,
} from '@monoes/monograph';
import { MONOGRAPH_IMPACT_OUTPUT_SCHEMA } from '../output-schemas.js';
import { getProjectCwd, type MCPTool, type MCPToolResult } from '../types.js';
import {
  ambiguityResult,
  declaredAt,
  guessedLines,
  includeTestsProperty,
  notFoundResult,
} from './impact-tools-shared.js';
import { sourceRootOf } from './index-location.js';
import {
  excludedByPath,
  fitted,
  matchesPath,
  type PageArgs,
  pageArgs,
  pageProperties,
  rowsFor,
  symbolLine,
} from './listing.js';
import { getDbPath, messageResult, text } from './shared.js';
import {
  omittedDistantLines,
  runLines,
  testLine,
  tierCounts,
  tierLines,
  tierOf,
} from './test-lines.js';

/** The shared "no one symbol" answers, with the structuredContent this tool promises. */
const withMessage = (r: MCPToolResult) => messageResult(r.content[0]?.text ?? '');

// ── monograph_impact ──────────────────────────────────────────────────────────

const CALLER_ROWS = 30;
const TEST_ROWS = 15;
/** The most tests one `allTests` answer lists; the rest page on. */
const ALL_TESTS_ROWS = 500;
const IMPORTER_ROWS = 10;
const TYPE_ROWS = 5;
const DOCUMENT_ROWS = 3;

export const monographImpactTool: MCPTool = {
  name: 'monograph_impact',
  description:
    'Blast radius: callers (production first), tests to run, risk score; paged. Several definitions list candidates (pick by nodeId or filePath).',
  inputSchema: {
    type: 'object',
    properties: {
      name: { type: 'string', description: 'Name or path:Qualified.Name' },
      nodeId: {
        type: 'string',
        description: 'Node id (preferred when known)',
      },
      filePath: {
        type: 'string',
        description: 'File path, or a trailing part, to pick one',
      },
      depth: { type: 'number', description: 'Max BFS depth (default 3, max 6)' },
      category: { type: 'string', enum: ['callers', 'tests', 'importers', 'types', 'documents'] },
      allTests: { type: 'boolean', description: 'List all tests' },
      includeDistant: {
        type: 'boolean',
      },
      ...pageProperties,
    },
    required: ['name'],
  },
  outputSchema: MONOGRAPH_IMPACT_OUTPUT_SCHEMA,
  _meta: { 'anthropic/alwaysLoad': true },
  handler: async (input) => {
    const { openDb, closeDb } = await import('@monoes/monograph');
    const { getMonographImpact, placeRank, productionFirst, symbolRefs, testCommands } =
      await import('@monoes/monograph');
    const db = openDb(getDbPath(), { fileMustExist: true });
    try {
      // Cap name/filePath; enforce depth ≤ 6 as documented in the schema description.
      const MAX_IMPACT_NAME_LEN = 512;
      const MAX_IMPACT_PATH_LEN = 4 * 1024;
      const rawImpactName = input.name as string;
      const impactName =
        typeof rawImpactName === 'string' && rawImpactName.length > MAX_IMPACT_NAME_LEN
          ? rawImpactName.slice(0, MAX_IMPACT_NAME_LEN)
          : rawImpactName;
      const rawImpactPath = input.filePath as string | undefined;
      const impactPath =
        typeof rawImpactPath === 'string' && rawImpactPath.length > MAX_IMPACT_PATH_LEN
          ? rawImpactPath.slice(0, MAX_IMPACT_PATH_LEN)
          : rawImpactPath;
      const rawDepth = input.depth as number | undefined;
      const depth =
        rawDepth === undefined
          ? undefined
          : typeof rawDepth === 'number' && Number.isFinite(rawDepth) && rawDepth > 0
            ? Math.min(Math.floor(rawDepth), 6)
            : 3;
      const result: MonographImpactResult = getMonographImpact(db, {
        name: impactName,
        filePath: impactPath,
        nodeId: input.nodeId as string | undefined,
        depth,
        includeDistant: input.includeDistant === true,
      });
      if (result.ambiguous)
        return withMessage(ambiguityResult(impactName, result.candidates ?? []));
      const root = result.node;
      if (!root) {
        const nodeId = input.nodeId;
        return withMessage(
          await notFoundResult(db, { name: impactName, filePath: impactPath, nodeId }),
        );
      }

      // Depth lives on the transitiveCallers grouping, not on the nodes — pair
      // each node with the depth the library reported it at.
      const callers: Caller[] = [
        ...result.directCallers.map((node) => ({
          node,
          depth: 1,
          tie: result.directKinds?.[node.id],
        })),
        ...(result.viaCallers ?? []).map((node) => ({ node, depth: 1, via: result.via[node.id] })),
        ...(result.valueReferences ?? []).map((node) => ({ node, depth: 1, value: true })),
        ...result.transitiveCallers.flatMap((group) =>
          group.nodes.map((node) => ({ node, depth: group.depth })),
        ),
      ];
      // Production before tests, subclasses and implementers first, then the
      // closest first: calls by name, then through a type, then uses as a value
      // or as a type.
      const kind = (c: Caller) => (c.tie === 'type' ? 3 : c.value ? 2 : c.via ? 1 : 0);
      callers.sort(
        (a, b) =>
          placeRank(a.node) - placeRank(b.node) ||
          Number(isSubtype(b)) - Number(isSubtype(a)) ||
          a.depth - b.depth ||
          kind(a) - kind(b) ||
          productionFirst(a.node, b.node),
      );

      const source = sourceRootOf(getProjectCwd());
      const ref = symbolRefs(db, source);
      const page = pageArgs(input);
      const run = (files: string[]) => testCommands(source, files);
      // One block of prose: a JSON copy of the same result doubled the output.
      const structuredContent: Record<string, unknown> = {
        symbol: {
          id: root.id,
          name: root.name,
          label: root.label,
          ...(typeof root.filePath === 'string' ? { filePath: root.filePath } : {}),
          ...(typeof root.startLine === 'number' ? { startLine: root.startLine } : {}),
        },
        riskLevel: result.riskLevel,
        riskScore: result.riskScore,
        possiblyIncomplete: Boolean(result.possiblyIncomplete),
        affectedFiles: result.affectedFiles,
        callerCount: callers.length,
        callers: callers.slice(0, CALLER_ROWS).map((c) => ({
          id: c.node.id,
          name: c.node.name,
          label: c.node.label,
          ...(typeof c.node.filePath === 'string' ? { filePath: c.node.filePath } : {}),
          ...(typeof c.node.startLine === 'number' ? { startLine: c.node.startLine } : {}),
          depth: c.depth,
          ...(typeof c.via === 'string' ? { via: c.via } : {}),
        })),
        rankedTests: result.rankedTests.slice(0, TEST_ROWS).map((t) => ({
          filePath: t.filePath,
          tier: tierOf(t),
        })),
        ...(result.overrides?.length ? { overrides: result.overrides } : {}),
      };
      return {
        ...text(fitted((scale) => renderImpact(result, root, callers, ref, run, page, scale))),
        structuredContent,
      };
    } finally {
      closeDb(db);
    }
  },
};

interface Caller {
  node: MonographNode;
  depth: number;
  /** The base type or union member the call names instead of the symbol. */
  via?: string;
  /** It passes the symbol on as a value, without calling it. */
  value?: boolean;
  /** A direct caller that extends or implements the symbol, or only names its type. */
  tie?: 'extends' | 'implements' | 'type';
}

const isSubtype = (c: Caller): boolean => c.tie === 'extends' || c.tie === 'implements';

const counted = (n: number, one: string, many: string): string =>
  n === 0 ? '' : `${n} ${n === 1 ? one : many}`;

/** Base members named in the note about an overriding symbol. */
const OVERRIDDEN_NAMED = 5;

/** Why an overriding symbol's callers may be missing; nothing for any other. */
function overrideNote(overrides: string[]): string[] {
  if (overrides.length === 0) return [];
  const rest = overrides.length - OVERRIDDEN_NAMED;
  const named = overrides.slice(0, OVERRIDDEN_NAMED).join(', ');
  const more = rest > 0 ? ` (+${rest} more)` : '';
  return [
    `Overrides ${named}${more}: a call of it may dispatch here, and not every such call is traced.`,
  ];
}

function renderImpact(
  result: MonographImpactResult,
  root: MonographNode,
  allCallers: Caller[],
  ref: (node: MonographNode, mention?: string) => SymbolRef,
  run: (files: string[]) => TestCommands,
  page: PageArgs,
  scale: number,
): string {
  const lines: string[] = [
    symbolLine(root, ref(root), page),
    '',
    // affectedFiles counts FILES, not symbols — the caller lists are the symbols.
    `Blast radius: ${allCallers.length} symbols across ${result.affectedFiles.length} files`,
    // Risk label comes from the library's own computeRiskLevel thresholds so
    // the severity shown here can never disagree with the score beside it.
    `Risk: ${result.riskLevel} (${result.riskScore.toFixed(2)})${result.possiblyIncomplete ? ', possibly incomplete' : ''}`,
    ...overrideNote(result.overrides ?? []),
    '',
  ];
  const wanted = (category: string) => !page.category || page.category === category;
  /** The page of one list, and the line saying where the next starts. */
  const paged = <T>(
    category: string,
    items: T[],
    fallback: number,
    hint = '',
    tiers?: (rest: T[]) => string,
  ) => {
    const rows =
      tiers && page.allTests
        ? Math.min(items.length, ALL_TESTS_ROWS)
        : rowsFor(page, fallback, scale);
    const shown = items.slice(page.offset, page.offset + rows);
    const next = page.offset + shown.length;
    // Ranked tests are cut by tier: say which tiers the rest holds and how to list them.
    const rest = tiers ? ` (${tiers(items.slice(next))})` : '';
    const all = tiers ? ', or allTests=true for all' : '';
    const more =
      next < items.length
        ? [
            `  … ${items.length - next} more${rest}: category=${category} offset=${next}${all}${hint}`,
          ]
        : [];
    return { shown, more };
  };
  const paths = (title: string, category: string, files: string[], fallback: number) => {
    const { shown, more } = paged(category, files, fallback);
    lines.push(title, ...shown.map((f) => `  ${f}`), ...more, '');
  };

  const untraced = result.possiblyIncomplete ? result.untracedImporters : [];
  const importers = untraced.filter((f) => matchesPath(page, f));
  if (importers.length > 0 && wanted('importers')) {
    paths(
      `Imported with no call traced (${importers.length}), so callers may be missing:`,
      'importers',
      importers,
      IMPORTER_ROWS,
    );
  }
  const tests = result.rankedTests.filter((t) => matchesPath(page, t.filePath));
  const allMentioned = result.rankedTests.length === 0 ? (result.mentionedTests ?? []) : [];
  const mentioned = allMentioned.filter((f) => matchesPath(page, f));
  if (wanted('tests')) {
    const distantNote = omittedDistantLines(
      result.omittedDistantTests ?? 0,
      'pass includeDistant=true to include',
    );
    if (tests.length > 0) {
      const { shown, more } = paged('tests', tests, TEST_ROWS, '', tierCounts);
      lines.push(`Tests to run (${tests.length}, closest first):`, ...shown.map(testLine), ...more);
      lines.push(
        ...tierLines(tests),
        ...distantNote,
        ...runLines(run(shown.map((t) => t.filePath))),
        '',
      );
    }
    if (result.rankedTests.length === 0) {
      if (mentioned.length > 0) {
        lines.push(
          'Tests that mention it (text match, not traced):',
          ...mentioned.map((f) => `  ${f}`),
          ...distantNote,
          '',
        );
      } else if (allMentioned.length === 0) {
        lines.push('Tests to run: none found by static analysis.', ...distantNote, '');
      }
    }
  }

  const callers = allCallers.filter((c) => matchesPath(page, c.node.filePath));
  if (callers.length > 0 && wanted('callers')) {
    const hint = ', or narrow with pathFilter';
    const { shown, more } = paged('callers', callers, CALLER_ROWS, hint);
    const from = page.offset ? ` from offset ${page.offset}` : '';
    const apart = [
      counted(
        callers.filter(isSubtype).length,
        'subclass or implementer',
        'subclasses or implementers',
      ),
      counted(
        callers.filter((c) => c.via).length,
        'via a base type or union',
        'via a base type or union',
      ),
      counted(callers.filter((c) => c.value).length, 'by value', 'by value'),
      counted(callers.filter((c) => c.tie === 'type').length, 'by type only', 'by type only'),
    ].filter(Boolean);
    const split = apart.length ? `: ${apart.join(', ')}` : '';
    lines.push(
      `Callers (${callers.length}${split}, showing ${shown.length}${from}, production first):`,
    );
    for (const { node, depth, via, value, tie } of shown) {
      // Only a direct caller names the symbol itself.
      const at = ref(node, depth === 1 ? root.name : undefined);
      const line = symbolLine(node, at, page, { quote: depth === 1 });
      const named = tie === 'type' ? 'type use' : tie;
      const how = via ? `via ${via}` : value ? 'value reference' : (named ?? `depth ${depth}`);
      lines.push(`  ${line} [${how}]`);
    }
    lines.push(...more);
  }
  const typed = (result.typeDependents ?? []).flatMap((group) =>
    group.nodes.map((node) => ({ node, depth: group.depth })),
  );
  const types = typed.filter((t) => matchesPath(page, t.node.filePath));
  if (types.length > 0 && wanted('types')) {
    const { shown, more } = paged('types', types, TYPE_ROWS);
    lines.push(
      '',
      `Type-only dependents (${types.length}, reached only through type references; not counted above):`,
      ...shown.map(
        ({ node, depth }) =>
          `  ${symbolLine(node, ref(node), page, { quote: false })} [depth ${depth}]`,
      ),
      ...more,
    );
  }
  const mentions = [...new Set((result.documents ?? []).map((d) => d.filePath ?? d.name))];
  const documents = mentions.filter((f) => matchesPath(page, f));
  if (documents.length > 0 && wanted('documents')) {
    lines.push('');
    paths(
      `Mentioned in documents (${documents.length}, not callers):`,
      'documents',
      documents,
      DOCUMENT_ROWS,
    );
  }
  const guessed = result.guessedCallers.filter((n) => matchesPath(page, n.filePath));
  lines.push(...guessedLines('Guessed callers', guessed));

  // A list that is empty only because of an argument must say so.
  const totals: Array<[string, number, number]> = [
    ['callers', allCallers.length, callers.length],
    ['tests', result.rankedTests.length || allMentioned.length, tests.length || mentioned.length],
    ['importers', untraced.length, importers.length],
    ['types', typed.length, types.length],
    ['documents', mentions.length, documents.length],
  ];
  const asked = totals.filter(([category]) => wanted(category));
  if (page.category === 'callers' && allCallers.length === 0) {
    lines.push('', 'No callers found for this symbol.');
  }
  // Not "no importers": the list holds only those with no call traced.
  if (page.category === 'importers' && untraced.length === 0) {
    lines.push('', 'No importer without a traced call.');
  }
  const excluded = asked.filter(([, total, left]) => total > 0 && left === 0);
  lines.push(
    ...excludedByPath(
      page,
      excluded.map(([category, total]) => [total, category]),
    ),
  );

  return lines.join('\n').trim();
}

// ── monograph_api_impact ──────────────────────────────────────────────────────

export const monographApiImpactTool: MCPTool = {
  name: 'monograph_api_impact',
  description:
    'Analyze the blast radius of an API route: finds the handler, performs forward BFS through CALLS edges, and computes a risk score.',
  inputSchema: {
    type: 'object',
    properties: {
      routePath: { type: 'string', description: 'Route path to analyze (e.g. /api/users)' },
      method: { type: 'string', description: 'Optional HTTP method filter: GET, POST, etc.' },
      includeTests: includeTestsProperty,
    },
    required: ['routePath'],
  },
  handler: async (input) => {
    const { openDb, closeDb } = await import('@monoes/monograph');
    const { getMonographApiImpact } = await import('@monoes/monograph');
    const db = openDb(getDbPath(), { fileMustExist: true });
    try {
      const result = getMonographApiImpact(db, {
        routePath: input.routePath as string,
        method: input.method as string | undefined,
        includeTests: input.includeTests === true,
      });
      if (!result.route)
        return text(
          `Route not found: ${input.routePath as string}. Run monograph_build or check the path.`,
        );
      const riskLabel =
        result.riskScore >= 0.7 ? 'HIGH' : result.riskScore >= 0.4 ? 'MEDIUM' : 'LOW';
      // Without a handler there are no callees to rate.
      const risk = result.handler ? `${riskLabel} (${result.riskScore.toFixed(2)})` : 'unknown';
      const lines: string[] = [
        `Route: ${result.route.method} ${result.route.path}  risk=${risk}`,
        `Declared: ${declaredAt(result.route.filePath, result.route.line)}`,
      ];
      if (result.handler) {
        const { name, filePath, startLine } = result.handler;
        const note = result.handlerNote ? `  [${result.handlerNote}]` : '';
        lines.push(`Handler: ${name}  ${declaredAt(filePath, startLine)}${note}`);
      } else if (result.inlineHandler) {
        const { startLine, endLine } = result.inlineHandler;
        lines.push(
          `Handler: inline function, lines ${startLine}-${endLine} of ${declaredAt(result.route.filePath, null)}: no symbol, so its callees are not listed (calls inside it are not traced to it)`,
        );
      } else {
        lines.push('Handler: not resolved to a symbol (an inline function, or an unknown name)');
      }
      if (result.callees.length > 0) {
        lines.push(`Callees (${result.callees.length}):`);
        for (const c of result.callees.slice(0, 15)) {
          const loc = c.node.filePath
            ? c.node.startLine != null
              ? `${c.node.filePath}:${c.node.startLine}`
              : c.node.filePath
            : '';
          lines.push(
            `  ${'  '.repeat(c.depth)}→ ${c.node.name} [${c.node.label}]${loc ? `  ${loc}` : ''}`,
          );
        }
        if (result.callees.length > 15) lines.push(`  … ${result.callees.length - 15} more`);
      }
      if (result.affectedProcesses.length > 0) {
        lines.push(`Affected processes: ${result.affectedProcesses.map((p) => p.name).join(', ')}`);
      }
      return text(lines.join('\n'));
    } finally {
      closeDb(db);
    }
  },
};
