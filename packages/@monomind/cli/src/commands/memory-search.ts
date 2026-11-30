/**
 * Memory Search Command
 * Split out of memory-crud.ts (file-size sweep), which re-exports it.
 */

import { memorySearchFallbackText } from '../knowledge/search-method.js';
import { DEFAULT_SEARCH_THRESHOLD } from '../memory/memory-bridge-core.js';
import { output } from '../output.js';
import type { Command, CommandContext, CommandResult } from '../types.js';
import { historyOption, wantsHistory } from './history-flag.js';
import { numberValue } from './number-option.js';

// Search command
export const searchCommand: Command = {
  name: 'search',
  description: 'Search memory with semantic/vector search',
  options: [
    {
      name: 'query',
      short: 'q',
      description: 'Search query',
      type: 'string',
      verbatim: true,
      required: true,
    },
    {
      name: 'namespace',
      short: 'n',
      description: 'Memory namespace',
      type: 'string',
      verbatim: true,
    },
    {
      name: 'limit',
      short: 'l',
      description: 'Maximum results',
      type: 'number',
      validate: numberValue('limit'),
      default: 10,
    },
    {
      name: 'threshold',
      description: 'Similarity threshold (0-1)',
      type: 'number',
      validate: numberValue('threshold'),
      default: DEFAULT_SEARCH_THRESHOLD,
    },
    {
      name: 'type',
      short: 't',
      description: 'Search type (semantic, keyword, hybrid)',
      type: 'string',
      default: 'semantic',
      choices: ['semantic', 'keyword', 'hybrid'],
    },
    {
      name: 'build-hnsw',
      description:
        'Force-build the HNSW ANN index against the current memory database, regardless of MONOMIND_HNSW_THRESHOLD, and cache it to disk. search() itself only uses this index automatically once the active embedded-entry count crosses the threshold — below it, brute-force cosine stays the search path. Requires the SQLite bridge to be available.',
      type: 'boolean',
      default: false,
    },
    historyOption('Also return knowledge-graph facts that have been closed'),
  ],
  examples: [
    {
      command: 'monomind memory search -q "authentication patterns"',
      description: 'Semantic search',
    },
    { command: 'monomind memory search -q "JWT" -t keyword', description: 'Keyword search' },
    {
      command: 'monomind memory search -q "test" --build-hnsw',
      description: 'Pre-build and cache the HNSW ANN index',
    },
  ],
  action: async (ctx: CommandContext): Promise<CommandResult> => {
    const query = (ctx.flags.query as string) || ctx.args[0];
    const namespace = (ctx.flags.namespace as string) || 'all';
    const limit = (ctx.flags.limit as number) || 10;
    const threshold = (ctx.flags.threshold as number) || DEFAULT_SEARCH_THRESHOLD;
    const searchType = (ctx.flags.type as string) || 'semantic';
    const buildHnsw = (ctx.flags['build-hnsw'] || ctx.flags.buildHnsw) as boolean;

    if (!query) {
      output.printError('Query is required. Use --query or -q');
      return { success: false, exitCode: 1 };
    }

    if (buildHnsw) {
      output.printInfo('Building HNSW ANN index...');
      try {
        const { bridgeForceBuildHNSW, bridgeGetHNSWStatus } = await import(
          '../memory/memory-bridge.js'
        );

        const startTime = Date.now();
        const built = await bridgeForceBuildHNSW();
        const buildTime = Date.now() - startTime;

        if (built) {
          const status = await bridgeGetHNSWStatus();
          output.printSuccess(`HNSW index built (${built.entryCount} vectors, ${buildTime}ms)`);
          output.writeln(output.dim(`  Dimensions: ${built.dimensions}, Metric: cosine`));
          if (built.cachePath) {
            output.writeln(output.dim(`  Cached to: ${built.cachePath}`));
          }
          if (status && status.activeEmbeddedEntries < status.thresholdEntries) {
            output.writeln(
              output.dim(
                `  Note: ${status.activeEmbeddedEntries} active embedded entries is below the ${status.thresholdEntries}-entry threshold — the search below still uses brute-force cosine (which is faster at this scale). This index is cached but won't be used automatically until the corpus grows past the threshold.`,
              ),
            );
          }
        } else {
          output.printWarning('HNSW index not available — the SQLite bridge could not be reached');
        }
        output.writeln();
      } catch (error) {
        output.printWarning(
          `HNSW build failed: ${error instanceof Error ? error.message : 'Unknown error'}`,
        );
        output.writeln(output.dim('  Falling back to brute-force search'));
        output.writeln();
      }
    }

    // Requested type only — the method that ACTUALLY ran is printed after the
    // search, from searchResult.searchMethod. Labelling this line "(semantic)"
    // used to claim a vector search that may never have happened.
    output.printInfo(`Searching: "${query}" (requested: ${searchType})`);
    output.writeln();

    try {
      const { searchEntries } = await import('../memory/memory-initializer.js');
      const options = { query, namespace, limit, threshold, includeHistory: wantsHistory(ctx) };
      const searchResult = await searchEntries(options);

      if (!searchResult.success) {
        output.printError(searchResult.error || 'Search failed');
        return { success: false, exitCode: 1 };
      }

      const { recordSearchUsage } = await import('../memory/search-usage.js');
      await recordSearchUsage('memory_search', searchResult.searchMethod, searchResult.results);

      const results = searchResult.results.map((r) => ({
        key: r.key,
        rank: r.orderScore ?? r.score,
        score: r.score,
        namespace: r.namespace,
        preview: r.content,
      }));

      const actualMethod = searchResult.searchMethod ?? 'unknown';
      const { fallbackReason, fallbackDetail } = searchResult;

      // `--type` is not (yet) threaded through to the backend — it cannot force
      // which search path runs. So the honest thing is to compare what was
      // requested against what actually ran and say so when they diverge,
      // rather than let the flag look like it did something it didn't.
      const METHOD_FAMILY: Record<string, 'semantic' | 'hybrid' | 'keyword' | 'unknown'> = {
        semantic: 'semantic',
        hybrid: 'hybrid',
        keyword: 'keyword',
        'keyword-fallback': 'keyword',
        'hash-vector': 'semantic',
        'hash-hybrid': 'hybrid',
        unknown: 'unknown',
      };
      const actualFamily = METHOD_FAMILY[actualMethod] ?? 'unknown';
      const typeMismatch = actualFamily !== 'unknown' && actualFamily !== searchType;

      if (ctx.flags.format === 'json') {
        output.printJson({
          query,
          searchType,
          searchMethod: actualMethod,
          ...(typeMismatch ? { requestedTypeHonored: false } : {}),
          ...(fallbackReason ? { fallbackReason } : {}),
          ...(fallbackDetail ? { fallbackDetail } : {}),
          results,
          searchTime: `${searchResult.searchTime}ms`,
        });
        return { success: true, data: results };
      }

      if (typeMismatch) {
        output.printWarning(
          `Requested --type ${searchType} but the backend used method "${actualMethod}" instead.`,
        );
      }

      // Performance stats — method first, so a keyword fallback is never hidden
      // behind a "(semantic)" header.
      const why = memorySearchFallbackText(searchResult);
      if (actualMethod === 'semantic') {
        output.writeln(output.dim('  Method: semantic (vector similarity)'));
      } else if (actualMethod === 'hybrid') {
        output.writeln(
          output.dim('  Method: hybrid (per-entry cosine, keyword overlap where no vector exists)'),
        );
      } else if (actualMethod === 'hash-vector' || actualMethod === 'hash-hybrid') {
        // A vector search did run, but over hash-fallback embeddings — the
        // scores are cosines of a lexical hash, not of a semantic model.
        output.printWarning(
          `Method: ${actualMethod}${why ? ` — ${why}` : ''}. Scores are cosines over deterministic hash embeddings, not semantic similarity.`,
        );
      } else if (actualMethod === 'unknown') {
        output.writeln(output.dim('  Method: unknown'));
      } else {
        output.printWarning(
          `Method: ${actualMethod}${why ? ` — ${why}` : ''}. Scores are token-overlap fractions, not vector similarity.`,
        );
      }
      output.writeln(output.dim(`  Search time: ${searchResult.searchTime}ms`));
      output.writeln(
        output.dim('  Ordered by Rank (Score and matched words combined, less for old entries)'),
      );
      output.writeln();

      if (results.length === 0) {
        output.printWarning('No results found');
        output.writeln(output.dim('Try: monomind memory store -k "key" --value "data"'));
        return { success: true, data: [] };
      }

      output.printTable({
        columns: [
          { key: 'key', header: 'Key', width: 20 },
          {
            key: 'rank',
            header: 'Rank',
            width: 6,
            align: 'right',
            format: (v) => Number(v).toFixed(2),
          },
          {
            key: 'score',
            header: 'Score',
            width: 7,
            align: 'right',
            format: (v) => Number(v).toFixed(2),
          },
          { key: 'namespace', header: 'Namespace', width: 12 },
          { key: 'preview', header: 'Preview', width: 35 },
        ],
        data: results,
      });

      output.writeln();
      output.printInfo(`Found ${results.length} results`);

      return { success: true, data: results };
    } catch (error) {
      output.printError(
        `Search failed: ${error instanceof Error ? error.message : 'Unknown error'}`,
      );
      return { success: false, exitCode: 1 };
    }
  },
};
