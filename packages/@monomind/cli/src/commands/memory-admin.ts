/**
 * Memory Admin Commands
 * deleteCommand, statsCommand, configureCommand
 */

import type { StoreCoverage } from '../memory/embedding-coverage.js';
import type { SearchUsageSummary } from '../memory/search-usage.js';
import { output } from '../output.js';
import { confirm, select } from '../prompt.js';
import { configManager } from '../services/config-file-manager.js';
import type { Command, CommandContext, CommandResult } from '../types.js';
import { monomindDir } from '../utils/setup-dir.mjs';
import { numberValue } from './number-option.js';

// Memory backends (needed for configureCommand)
const BACKENDS = [
  {
    value: 'lancedb',
    label: 'LanceDB (legacy alias)',
    hint: 'Historical name — now backed by SQLite',
  },
  { value: 'sqlite', label: 'SQLite', hint: 'Lightweight local storage' },
  { value: 'hybrid', label: 'Hybrid', hint: 'SQLite with vector search (recommended)' },
  { value: 'memory', label: 'In-Memory', hint: 'Fast but non-persistent' },
];

// Delete command
export const deleteCommand: Command = {
  name: 'delete',
  aliases: ['rm'],
  description: 'Delete a memory entry (SQLite-backed, Memory Palace, or knowledge chunk)',
  options: [
    {
      name: 'key',
      short: 'k',
      description: 'Storage key',
      type: 'string',
      verbatim: true,
    },
    {
      name: 'namespace',
      short: 'n',
      description: 'Memory namespace',
      type: 'string',
      verbatim: true,
      default: 'default',
    },
    {
      name: 'source',
      short: 's',
      description: 'Source to delete from: lancedb, palace, knowledge',
      type: 'string',
      default: 'lancedb',
      choices: ['lancedb', 'palace', 'knowledge'],
    },
    {
      name: 'id',
      description: 'Entry ID (palace/knowledge)',
      type: 'string',
      verbatim: true,
    },
    {
      name: 'force',
      short: 'f',
      description: 'Skip confirmation',
      type: 'boolean',
      default: false,
    },
  ],
  examples: [
    { command: 'monomind memory delete -k "mykey"', description: 'Delete memory entry' },
    {
      command: 'monomind memory delete -k "lesson" -n "lessons"',
      description: 'Delete from specific namespace',
    },
    {
      command: 'monomind memory delete --source palace --id "abc123"',
      description: 'Delete Memory Palace drawer',
    },
    {
      command: 'monomind memory delete --source knowledge --id "chunk-42" -f',
      description: 'Delete knowledge chunk (no confirm)',
    },
  ],
  action: async (ctx: CommandContext): Promise<CommandResult> => {
    const source = (ctx.flags.source as string) || 'lancedb';
    const force = ctx.flags.force as boolean;

    if (source === 'lancedb') {
      const key = (ctx.flags.key as string) || ctx.args[0];
      const namespace = (ctx.flags.namespace as string) || 'default';
      if (!key) {
        output.printError('Key is required. Use: memory delete -k "key" [-n "namespace"]');
        return { success: false, exitCode: 1 };
      }
      if (!force && ctx.interactive) {
        const confirmed = await confirm({
          message: `Delete memory entry "${key}" from namespace "${namespace}"?`,
          default: false,
        });
        if (!confirmed) {
          output.printInfo('Operation cancelled');
          return { success: true };
        }
      }
      try {
        const { deleteEntry } = await import('../memory/memory-initializer.js');
        const result = await deleteEntry({ key, namespace });
        if (!result.success) {
          output.printError((result as any).error || 'Failed to delete');
          return { success: false, exitCode: 1 };
        }
        if (result.deleted) {
          output.printSuccess(`Deleted "${key}" from namespace "${namespace}"`);
          output.printInfo(`Remaining entries: ${result.remainingEntries}`);
        } else {
          output.printWarning(`Key not found: "${key}" in namespace "${namespace}"`);
        }
        return { success: result.deleted, data: result };
      } catch (error) {
        output.printError(
          `Failed to delete: ${error instanceof Error ? error.message : 'Unknown error'}`,
        );
        return { success: false, exitCode: 1 };
      }
    }

    // palace or knowledge — JSONL file delete
    const id = (ctx.flags.id as string) || ctx.args[0];
    if (!id) {
      output.printError('Entry ID is required for palace/knowledge delete. Use --id');
      return { success: false, exitCode: 1 };
    }
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(id)) {
      output.printError('ID must be 1-128 chars: alphanumeric, underscore, or hyphen only');
      return { success: false, exitCode: 1 };
    }
    const fs = await import('node:fs');
    const path = await import('node:path');
    const filePath =
      source === 'palace'
        ? path.join(monomindDir(process.cwd()), 'palace', 'drawers.jsonl')
        : path.join(monomindDir(process.cwd()), 'knowledge', 'chunks.jsonl');

    if (!fs.existsSync(filePath)) {
      output.printError(`File not found: ${filePath}`);
      return { success: false, exitCode: 1 };
    }
    const MAX_MEMORY_FILE_BYTES = 50 * 1024 * 1024; // 50 MB
    if (fs.statSync(filePath).size > MAX_MEMORY_FILE_BYTES) {
      output.printError(`Memory file too large (> 50 MB): ${filePath}`);
      return { success: false, exitCode: 1 };
    }

    let entries: any[];
    try {
      const raw = fs.readFileSync(filePath, 'utf8');
      entries = [];
      for (const line of raw.split('\n').filter(Boolean)) {
        try {
          entries.push(JSON.parse(line));
        } catch {
          output.printError(`Malformed JSONL entry in ${source} file`);
          return { success: false, exitCode: 1 };
        }
      }
    } catch (err) {
      output.printError(
        `Failed to read ${source} file: ${err instanceof Error ? err.message : 'Unknown error'}`,
      );
      return { success: false, exitCode: 1 };
    }

    const idx = entries.findIndex((e) => e.id === id);
    if (idx === -1) {
      output.printWarning(`Entry not found with id "${id}"`);
      return { success: false, exitCode: 1 };
    }

    if (!force && ctx.interactive) {
      const confirmed = await confirm({
        message: `Delete ${source} entry "${id}"?`,
        default: false,
      });
      if (!confirmed) {
        output.printInfo('Operation cancelled');
        return { success: true };
      }
    }

    entries.splice(idx, 1);
    try {
      const tmpPath = `${filePath}.tmp`;
      fs.writeFileSync(
        tmpPath,
        entries.map((e) => JSON.stringify(e)).join('\n') + (entries.length ? '\n' : ''),
      );
      fs.renameSync(tmpPath, filePath);
      output.printSuccess(`Deleted ${source} entry "${id}"`);
      output.printInfo(`Remaining entries: ${entries.length}`);
      return { success: true, data: { id, deleted: true, remainingEntries: entries.length } };
    } catch (err) {
      output.printError(
        `Failed to write ${source} file: ${err instanceof Error ? err.message : 'Unknown error'}`,
      );
      return { success: false, exitCode: 1 };
    }
  },
};

/** `knowledge_search 4, doc_search 1`, largest first. */
const mix = (counts: Record<string, number>): string =>
  Object.entries(counts)
    .sort((a, b) => b[1] - a[1])
    .map(([name, n]) => `${name} ${n}`)
    .join(', ') || 'N/A';

function printSearchUsage(usage: SearchUsageSummary): void {
  const rate = `${(usage.zeroHitRate * 100).toFixed(1)}% (${usage.zeroHits})`;
  output.writeln();
  output.writeln(output.bold('Search Usage'));
  output.printTable({
    columns: [
      { key: 'metric', header: 'Metric', width: 20 },
      { key: 'value', header: 'Value', width: 50, align: 'right' },
    ],
    data: [
      { metric: 'Searches', value: usage.searches.toLocaleString() },
      { metric: 'Found Nothing', value: usage.searches ? rate : 'N/A' },
      { metric: 'Method', value: mix(usage.byMethod) },
      { metric: 'Surface', value: mix(usage.bySurface) },
      { metric: 'Entries Returned', value: usage.accessedEntries.toLocaleString() },
    ],
  });
}

// Stats command
export const statsCommand: Command = {
  name: 'stats',
  description: 'Show memory statistics',
  action: async (ctx: CommandContext): Promise<CommandResult> => {
    // Compute stats directly from the memory bridge (there is no memory_stats MCP tool)
    try {
      const { bridgeListEntries, bridgeGetDbPath } = await import('../memory/memory-bridge.js');
      const listed = await bridgeListEntries({ limit: 10000 });
      if (!listed?.success) throw new Error('memory backend unavailable');
      const entries = listed.entries;
      const totalBytes = entries.reduce((s: number, e: any) => s + (e.content || '').length, 0);
      const times = entries
        .map((e: any) => e.updatedAt || e.createdAt)
        .filter(Boolean)
        .sort();

      // Real configured backend (falls back to the config default when unset).
      const memoryConfig = configManager.get(ctx.cwd, 'memory') as { backend?: string } | undefined;
      const configuredBackend = memoryConfig?.backend || 'hybrid';
      // The actual storage engine currently in use for reads/writes is always
      // SQLite (better-sqlite3, sql.js WASM fallback — see memory-bridge.ts) —
      // report the real on-disk path, not the configured (but not-yet-wired)
      // backend's path.
      const realLocation = bridgeGetDbPath();
      // Entries that should have a vector, and how many do, per store (#897).
      // The other statistics are shown even when this cannot be computed.
      const coverage: StoreCoverage[] = [];
      let describeCoverage = (_: StoreCoverage): string => 'unknown';
      try {
        const embeddings = await import('../memory/embedding-coverage.js');
        describeCoverage = embeddings.describeCoverage;
        for (const store of embeddings.listMemoryStores(ctx.cwd)) {
          coverage.push(await embeddings.storeCoverage(store));
        }
      } catch (e) {
        output.printWarning(
          `Embedding coverage unavailable: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
      const projectVectors = coverage.find((c) => c.store === 'project')?.embedded ?? 0;
      const { searchUsageSummary } = await import('../memory/search-usage.js');
      const searchUsage = await searchUsageSummary();

      const statsResult = {
        totalEntries: entries.length,
        totalSize:
          totalBytes >= 1048576
            ? `${(totalBytes / 1048576).toFixed(1)} MB`
            : totalBytes >= 1024
              ? `${(totalBytes / 1024).toFixed(1)} KB`
              : `${totalBytes} B`,
        version: 'sqlite',
        backend: `SQLite (configured: ${configuredBackend})`,
        location: realLocation,
        oldestEntry: times[0] ? new Date(times[0]).toISOString() : null,
        newestEntry: times.length ? new Date(times[times.length - 1]).toISOString() : null,
      };

      const stats = {
        backend: statsResult.backend,
        entries: {
          total: statsResult.totalEntries,
          vectors: projectVectors,
          text: statsResult.totalEntries,
        },
        storage: {
          total: statsResult.totalSize,
          location: statsResult.location,
        },
        version: statsResult.version,
        oldestEntry: statsResult.oldestEntry,
        newestEntry: statsResult.newestEntry,
        embeddingCoverage: coverage,
        searchUsage,
      };

      if (ctx.flags.format === 'json') {
        output.printJson(stats);
        return { success: true, data: stats };
      }

      output.writeln();
      output.writeln(output.bold('Memory Statistics'));
      output.writeln();

      output.writeln(output.bold('Overview'));
      output.printTable({
        columns: [
          { key: 'metric', header: 'Metric', width: 20 },
          { key: 'value', header: 'Value', width: 30, align: 'right' },
        ],
        data: [
          { metric: 'Backend', value: stats.backend },
          { metric: 'Version', value: stats.version },
          { metric: 'Total Entries', value: stats.entries.total.toLocaleString() },
          { metric: 'Total Storage', value: stats.storage.total },
          { metric: 'Location', value: stats.storage.location },
        ],
      });

      output.writeln();
      output.writeln(output.bold('Timeline'));
      output.printTable({
        columns: [
          { key: 'metric', header: 'Metric', width: 20 },
          { key: 'value', header: 'Value', width: 30, align: 'right' },
        ],
        data: [
          { metric: 'Oldest Entry', value: stats.oldestEntry || 'N/A' },
          { metric: 'Newest Entry', value: stats.newestEntry || 'N/A' },
        ],
      });

      if (coverage.length) {
        output.writeln();
        output.writeln(output.bold('Embedding Coverage'));
        output.printTable({
          columns: [
            { key: 'metric', header: 'Store', width: 20 },
            { key: 'value', header: 'With a vector', width: 30, align: 'right' },
          ],
          data: coverage.map((c) => ({
            metric: c.store,
            value: c.error ? 'unreadable' : describeCoverage(c),
          })),
        });
        if (coverage.some((c) => c.embedded < c.total)) {
          output.writeln(output.dim('  Fill the gaps with `monomind memory backfill`.'));
        }
      }

      if (searchUsage) printSearchUsage(searchUsage);

      return { success: true, data: stats };
    } catch (error) {
      output.printError(
        `Failed to get stats: ${error instanceof Error ? error.message : 'Unknown error'}`,
      );
      return { success: false, exitCode: 1 };
    }
  },
};

// Configure command
export const configureCommand: Command = {
  name: 'configure',
  aliases: ['config'],
  description:
    'Record memory settings in config. The path, cache size and HNSW values are recorded but not applied; only the backend label is read (by memory stats)',
  options: [
    {
      name: 'backend',
      short: 'b',
      description: 'Memory backend',
      type: 'string',
      choices: BACKENDS.map((b) => b.value),
    },
    {
      name: 'path',
      description: 'Storage path',
      type: 'string',
    },
    {
      name: 'cache-size',
      description: 'Cache size in MB',
      type: 'number',
      validate: numberValue('cache-size'),
    },
    {
      name: 'hnsw-m',
      description: 'HNSW M parameter',
      type: 'number',
      validate: numberValue('hnsw-m'),
      default: 16,
    },
    {
      name: 'hnsw-ef',
      description: 'HNSW ef parameter',
      type: 'number',
      validate: numberValue('hnsw-ef'),
      default: 200,
    },
  ],
  action: async (ctx: CommandContext): Promise<CommandResult> => {
    let backend = ctx.flags.backend as string;

    if (!backend && ctx.interactive) {
      backend = await select({
        message: 'Select memory backend:',
        options: BACKENDS,
        default: 'hybrid',
      });
    }

    const config = {
      backend: backend || 'hybrid',
      path: ctx.flags.path || './data/memory',
      cacheSize: ctx.flags['cache-size'] || 256,
      hnsw: {
        m: ctx.flags['hnsw-m'] || 16,
        ef: ctx.flags['hnsw-ef'] || 200,
      },
    };

    output.writeln();
    output.printInfo('Memory Configuration');
    output.writeln();

    output.printTable({
      columns: [
        { key: 'setting', header: 'Setting', width: 20 },
        { key: 'value', header: 'Value', width: 25 },
      ],
      data: [
        { setting: 'Backend', value: config.backend },
        { setting: 'Storage Path', value: config.path },
        { setting: 'Cache Size', value: `${config.cacheSize} MB` },
        { setting: 'HNSW M', value: config.hnsw.m },
        { setting: 'HNSW ef', value: config.hnsw.ef },
      ],
    });

    output.writeln();
    try {
      configManager.set(ctx.cwd, 'memory', config);
    } catch (error) {
      output.printError(error instanceof Error ? error.message : String(error));
      return { success: false, exitCode: 1 };
    }
    output.printSuccess('Memory configuration updated');

    return { success: true, data: config };
  },
};
