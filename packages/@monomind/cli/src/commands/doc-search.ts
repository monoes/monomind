import {
  combineSearchMethods,
  describeSearchMethod,
  type SearchMethodReport,
} from '../knowledge/search-method.js';
import { storeFailureOf } from '../memory/memory-crud-shared.js';
import { output } from '../output.js';
import type { Command, CommandContext, CommandResult } from '../types.js';
import { FILTER_OPTIONS, hasFilter, libraryFilterFromFlags } from './doc-filters.js';
import { numberValue } from './number-option.js';

export const searchDocCommand: Command = {
  name: 'search',
  description: 'Semantic search over indexed documents',
  options: [
    { name: 'query', short: 'q', description: 'Search query', type: 'string', required: true },
    {
      name: 'limit',
      short: 'l',
      description: 'Max results (default: 10)',
      type: 'number',
      validate: numberValue('limit'),
      default: 10,
    },
    {
      name: 'scope',
      short: 's',
      description: 'Knowledge scope (default: shared)',
      type: 'string',
      default: 'shared',
    },
    {
      name: 'min-score',
      description:
        'Minimum score for both methods (default per method: 0.3; 0.55 cosine without a shared word)',
      type: 'number',
      validate: numberValue('min-score'),
    },
    {
      name: 'store',
      description:
        'Which store(s): project | global | all (default: all — project results win ties)',
      type: 'string',
      default: 'all',
      choices: ['project', 'global', 'all'],
    },
    {
      name: 'surfaces',
      description:
        'Override routing: comma list of chunks,kg,rules,memory (default: chunks plus the router picks)',
      type: 'string',
    },
    // RCL-09: the same library facets as `doc list`, applied to chunk hits.
    ...FILTER_OPTIONS,
    { name: 'json', description: 'Emit JSON for programmatic use', type: 'boolean' },
  ],
  examples: [
    {
      command: 'monomind doc search -q "authentication flow"',
      description: 'Search project + global brain',
    },
    {
      command: 'monomind doc search -q "pricing notes" --store global',
      description: 'Search only the personal global brain',
    },
  ],
  action: async (ctx: CommandContext): Promise<CommandResult> => {
    const query = String(ctx.flags.query || ctx.args[0] || '');
    if (!query) {
      output.printError('Query required: monomind doc search -q "your query"');
      return { success: false, exitCode: 1 };
    }

    const { searchKnowledge } = await import('../knowledge/document-pipeline.js');
    const { routeQuery, surfacesFor } = await import('../memory/query-router.js');
    const storeFlag = String(ctx.flags.store || 'all');
    const limit = Number(ctx.flags.limit || 10);

    // Same surface routing as the MCP knowledge_search tool: documents plus the
    // surfaces the rule-based router points at; --surfaces overrides it.
    const route = routeQuery(query);
    const VALID_SURFACES = ['chunks', 'kg', 'rules', 'memory'];
    const rawSurfaces = String(ctx.flags.surfaces || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    // A typo must not search places the caller did not ask for.
    const invalidSurfaces = rawSurfaces.filter((s) => !VALID_SURFACES.includes(s));
    if (invalidSurfaces.length) {
      output.printError(
        `Unknown surface(s): ${invalidSurfaces.join(', ')}. Use any of: ${VALID_SURFACES.join(', ')}`,
      );
      return { success: false, exitCode: 1 };
    }
    const surfaces: string[] = rawSurfaces.length ? rawSurfaces : surfacesFor(route);

    // RCL-09 + access filters: evaluated inside candidate selection; when any
    // document filter is active, non-document surfaces (kg, rules, memory) are
    // skipped because they carry no document path or tags.
    const filter = libraryFilterFromFlags(ctx);
    const filterActive = hasFilter(filter);

    // How the document search really ran: keyword must not pass as semantic.
    let chunkMethod: SearchMethodReport = {};
    const chunkOpts = {
      scope: String(ctx.flags.scope || 'shared'),
      limit,
      minScore: ctx.flags['min-score'] === undefined ? undefined : Number(ctx.flags['min-score']),
      store: (storeFlag === 'project' || storeFlag === 'global' ? storeFlag : 'all') as
        | 'project'
        | 'global'
        | 'all',
      ...(filterActive ? { filter } : {}),
      onMethod: (report: typeof chunkMethod) => {
        chunkMethod = report;
      },
    };

    const bridge = await import('../memory/memory-bridge.js');
    const kg = await import('../memory/memory-kg.js');
    const otherSurfaces = chunkOpts.store !== 'global' && !filterActive;
    const [chunkExcerpts, graph, rules, memories] = await Promise.all([
      surfaces.includes('chunks') ? searchKnowledge(query, chunkOpts) : [],
      otherSurfaces && surfaces.includes('kg')
        ? kg.kgSearch({ query, limit: 6, followSources: true }).catch(() => null)
        : null,
      otherSurfaces && surfaces.includes('rules')
        ? bridge
            .bridgeSearchEntries({ query, namespace: 'rules', limit: 3, threshold: 0.35 })
            .catch(() => null)
        : null,
      otherSurfaces && surfaces.includes('memory')
        ? Promise.all([
            bridge
              .bridgeSearchEntries({ query, namespace: 'patterns', limit: 3 })
              .catch(() => null),
            bridge.bridgeSearchEntries({ query, namespace: 'default', limit: 3 }).catch(() => null),
          ]).then(([patterns, defaults]) => {
            if (!patterns && !defaults) return null;
            const patternResults = patterns?.results ?? [];
            const defaultResults = defaults?.results ?? [];
            const seen = new Set<string>();
            const results = [...patternResults, ...defaultResults]
              .filter((r) => {
                if (seen.has(r.id)) return false;
                seen.add(r.id);
                return true;
              })
              .sort((a, b) => (b.score ?? 0) - (a.score ?? 0))
              .slice(0, 3);
            return {
              ...(patterns ?? defaults)!,
              ...combineSearchMethods([patterns, defaults]),
              results,
              patternResults,
              defaultResults,
            };
          })
        : null,
    ]);

    const { matchesLibraryFilter } = await import('../knowledge/library.js');
    const wanted = (e: (typeof chunkExcerpts)[number]) =>
      !filterActive ||
      matchesLibraryFilter(
        {
          filePath: e.filePath,
          scope: e.scope,
          contentHash: '',
          chunkCount: 0,
          size: 0,
          indexedAt: '',
          ...(e.provenance?.canonicalUrl ? { canonicalUrl: e.provenance.canonicalUrl } : {}),
          ...(e.provenance ? { provenance: e.provenance } : {}),
        },
        filter,
        Date.now(),
        { rootDir: bridge.getProjectRoot() },
      );

    // A fact that cites a document chunk points at it (#907).
    const { fuseWithGraphSources } = await import('../knowledge/graph-sources.js');
    const { results: fused } = await fuseWithGraphSources(
      query,
      [
        {
          surface: 'chunks',
          items: chunkExcerpts.map((e) => ({
            ...e,
            ...chunkMethod,
            id: e.id || `${e.filePath}#${e.chunkIndex}`,
            kind: 'excerpt' as const,
          })),
        },
        {
          surface: 'kg',
          items: (graph?.triplets ?? []).map((t, i) => ({
            ...t,
            id: `kg:${i}:${t.source}|${t.relation}|${t.target}`,
            kind: 'triplet' as const,
          })),
        },
        {
          surface: 'rules',
          items: (rules?.results ?? []).map((r) => ({
            id: r.id,
            kind: 'rule' as const,
            key: r.key,
            text: r.content,
            score: r.score,
            importance: 0.7,
          })),
        },
        ...(rawSurfaces.length === 0 && route.surfaces.includes('memory')
          ? [
              {
                surface: 'memory' as const,
                items: (memories?.patternResults ?? []).map((r) => ({
                  id: r.id,
                  kind: 'memory' as const,
                  key: r.key,
                  text: r.content,
                  score: r.score,
                })),
              },
              {
                surface: 'memory' as const,
                fallback: true,
                items: (memories?.defaultResults ?? []).map((r) => ({
                  id: r.id,
                  kind: 'memory' as const,
                  key: r.key,
                  text: r.content,
                  score: r.score,
                })),
              },
            ]
          : [
              {
                surface: 'memory' as const,
                fallback: rawSurfaces.length === 0 && !route.surfaces.includes('memory'),
                items: (memories?.results ?? []).map((r) => ({
                  id: r.id,
                  kind: 'memory' as const,
                  key: r.key,
                  text: r.content,
                  score: r.score,
                })),
              },
            ]),
      ],
      route,
      limit,
      { ...chunkOpts, keep: wanted },
      graph,
    );

    const { recordSearchUsage } = await import('../memory/search-usage.js');
    const ran =
      chunkMethod.searchMethod ?? rules?.searchMethod ?? memories?.searchMethod ?? graph?.method;
    await recordSearchUsage('doc_search', ran, fused);

    // A store that cannot be used must not read as one with no results.
    const { GLOBAL_BRAIN_SENTINEL, storeDbPath } = await import('../knowledge/document-store.js');
    const failures = [
      ...new Set(
        [storeDbPath(chunkOpts.scope), undefined, GLOBAL_BRAIN_SENTINEL]
          .map((dbPath) => storeFailureOf(bridge, dbPath))
          .filter((failure) => failure !== null),
      ),
    ];
    for (const failure of failures) output.printError(failure);
    const finish = (data: unknown): CommandResult =>
      failures.length ? { success: false, exitCode: 1, data } : { success: true, data };

    if (ctx.flags.json === true) {
      output.writeln(JSON.stringify(fused, null, 2));
      return finish(fused);
    }

    const method = chunkMethod.searchMethod
      ? `documents searched: ${describeSearchMethod(chunkMethod)}`
      : undefined;
    const skippedNote =
      filterActive && surfaces.some((s) => s !== 'chunks')
        ? 'filtered: documents only (kg, rules and memory carry no path or tags)'
        : undefined;

    if (!fused.length) {
      if (!failures.length) output.writeln(output.dim('No results found.'));
      if (method) output.writeln(output.dim(method));
      if (skippedNote) output.writeln(output.dim(skippedNote));
      return finish([]);
    }

    output.writeln(
      output.bold(`${fused.length} results ${output.dim(`(surfaces: ${surfaces.join(',')})`)}:`),
    );
    if (method) output.writeln(output.dim(method));
    if (skippedNote) output.writeln(output.dim(skippedNote));
    output.writeln();

    for (let i = 0; i < fused.length; i++) {
      const r = fused[i] as Record<string, unknown>;
      const n = output.highlight(`${i + 1}.`);
      if (r.kind === 'triplet') {
        const fact =
          r.fact && r.fact !== `${r.source} ${r.relation} ${r.target}`
            ? ` ${output.dim(`(${String(r.fact).slice(0, 160)})`)}`
            : '';
        output.writeln(`${n} ${output.dim('[kg]')} ${r.source} —${r.relation}→ ${r.target}${fact}`);
      } else if (r.kind === 'rule' || r.kind === 'memory') {
        output.writeln(
          `${n} ${output.dim(`[${r.kind}]`)} ${String(r.text || '')
            .replace(/\s+/g, ' ')
            .slice(0, 200)}`,
        );
      } else {
        const origin = r.scope === 'global' ? ` ${output.dim('[global]')}` : '';
        const sim = r.via
          ? '(cited by the graph) '
          : typeof r.similarity === 'number'
            ? `(${r.similarity.toFixed(3)}) `
            : '';
        const prov = r.provenance as { title?: string; capturedAt?: string } | undefined;
        output.writeln(`${n} ${output.dim(sim)}${prov?.title ?? r.filePath ?? 'unknown'}${origin}`);
        const text = String(r.text || '');
        output.writeln(`   ${output.dim(text.length > 200 ? `${text.slice(0, 200)}...` : text)}`);
        for (const line of (r.relations as string[] | undefined) ?? [])
          output.writeln(output.dim(`   [kg] ${line}`));
        // RCL-10: the anchor is what turns this hit into a citation —
        // `monomind doc cite <doc> --anchor <anchor>` prints the passage.
        if (r.anchor) {
          output.writeln(output.dim(`   cite: ${r.anchor} · chars ${r.startChar}-${r.endChar}`));
        }
      }
      output.writeln();
    }

    return finish(fused);
  },
};
