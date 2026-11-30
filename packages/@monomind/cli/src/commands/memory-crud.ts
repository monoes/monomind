/**
 * Memory CRUD Commands
 * store, retrieve; search lives in memory-search.ts and is re-exported here
 */

import { output } from '../output.js';
import { input } from '../prompt.js';
import type { Command, CommandContext, CommandResult } from '../types.js';
import { staleRuntime, staleRuntimeNotice } from '../utils/stale-runtimes.js';
import { historyOption, wantsHistory } from './history-flag.js';
import { numberValue } from './number-option.js';

// Store command
export const storeCommand: Command = {
  name: 'store',
  description: 'Store data in memory',
  options: [
    {
      name: 'key',
      short: 'k',
      description: 'Storage key/namespace',
      type: 'string',
      verbatim: true,
      required: true,
    },
    {
      name: 'value',
      // Note: No short flag - global -v is reserved for verbose
      description: 'Value to store (use --value)',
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
      name: 'ttl',
      description: 'Time to live in seconds',
      type: 'number',
      validate: numberValue('ttl'),
    },
    {
      name: 'tags',
      description: 'Comma-separated tags',
      type: 'string',
      verbatim: true,
    },
    {
      name: 'vector',
      description: 'Store as vector embedding',
      type: 'boolean',
      default: false,
    },
    {
      name: 'upsert',
      short: 'u',
      description: 'Update if key exists (insert or replace)',
      type: 'boolean',
      default: false,
    },
  ],
  examples: [
    {
      command: 'monomind memory store -k "api/auth" --value "JWT implementation"',
      description: 'Store text',
    },
    {
      command: 'monomind memory store -k "pattern/singleton" --vector',
      description: 'Store vector',
    },
    {
      command: 'monomind memory store -k "pattern" --value "updated" --upsert',
      description: 'Update existing',
    },
  ],
  action: async (ctx: CommandContext): Promise<CommandResult> => {
    const key = ctx.flags.key as string;
    // A bare `--value` parses as `true`: that is no value.
    const flagValue = typeof ctx.flags.value === 'string' ? ctx.flags.value : '';
    let value = flagValue || ctx.args[0];
    // Issue #226: `-v` is the GLOBAL verbose flag, not a short form of
    // --value, so `store -k k -v "text"` sets verbose and leaves "text" as a
    // positional. The positional fallback above still stores it, so nothing is
    // lost — but the user believes they passed --value, and every later
    // surprise (a differently-quoted value, an extra word arriving as args[1]
    // and being dropped) reads as the store having silently failed. Say so
    // once, at the point the fallback actually fires.
    if (!ctx.flags.value && ctx.args[0] && ctx.flags.verbose) {
      output.printWarning(
        '-v is the global verbose flag, not --value. Storing the positional argument ' +
          `"${String(ctx.args[0]).slice(0, 40)}" as the value — pass --value to be explicit.`,
      );
    }
    const namespace = (ctx.flags.namespace as string) || 'default';
    const ttl = ctx.flags.ttl as number;
    const tags = ctx.flags.tags ? (ctx.flags.tags as string).split(',') : [];
    const asVector = ctx.flags.vector as boolean;
    const upsert = ctx.flags.upsert as boolean;

    if (!key) {
      output.printError('Key is required. Use --key or -k');
      return { success: false, exitCode: 1 };
    }

    if (!value && ctx.interactive) {
      value = await input({
        message: 'Enter value to store:',
        validate: (v) => v.length > 0 || 'Value is required',
      });
    }

    if (!value) {
      output.printError('Value is required. Use --value');
      return { success: false, exitCode: 1 };
    }

    const storeData = {
      key,
      namespace,
      value,
      ttl,
      tags,
      asVector,
      storedAt: new Date().toISOString(),
      size: Buffer.byteLength(value, 'utf8'),
    };

    output.printInfo(`Storing in ${namespace}/${key}...`);

    // Use direct sql.js storage with automatic embedding generation
    try {
      const { storeEntry } = await import('../memory/memory-initializer.js');

      if (asVector) {
        output.writeln(output.dim('  Generating embedding vector...'));
      }

      const result = await storeEntry({
        key,
        value,
        namespace,
        generateEmbeddingFlag: true, // Always generate embeddings for semantic search
        tags,
        ttl,
        upsert,
      });

      if (!result.success) {
        output.printError(result.error || 'Failed to store');
        return { success: false, exitCode: 1 };
      }

      output.writeln();
      output.printTable({
        columns: [
          { key: 'property', header: 'Property', width: 15 },
          { key: 'val', header: 'Value', width: 40 },
        ],
        data: [
          { property: 'Key', val: key },
          { property: 'Namespace', val: namespace },
          { property: 'Size', val: `${storeData.size} bytes` },
          { property: 'TTL', val: ttl ? `${ttl}s` : 'None' },
          { property: 'Tags', val: tags.length > 0 ? tags.join(', ') : 'None' },
          {
            property: 'Vector',
            val: result.embedding ? `Yes (${result.embedding.dimensions}-dim)` : 'No',
          },
          { property: 'ID', val: result.id.substring(0, 20) },
        ],
      });

      output.writeln();
      output.printSuccess('Data stored successfully');
      // An upgrade that moved the runtime pin: say why there is no vector.
      const stale = result.embedding ? undefined : staleRuntime('@huggingface/transformers');
      if (stale) output.printWarning(`Stored without a vector: ${staleRuntimeNotice(stale)}`);

      return { success: true, data: { ...storeData, id: result.id, embedding: result.embedding } };
    } catch (error) {
      output.printError(
        `Failed to store: ${error instanceof Error ? error.message : 'Unknown error'}`,
      );
      return { success: false, exitCode: 1 };
    }
  },
};

// Retrieve command
export const retrieveCommand: Command = {
  name: 'retrieve',
  aliases: ['get'],
  description: 'Retrieve data from memory',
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
    historyOption('Also return a knowledge-graph fact that has been closed'),
  ],
  action: async (ctx: CommandContext): Promise<CommandResult> => {
    const key = (ctx.flags.key as string) || ctx.args[0];
    const namespace = ctx.flags.namespace as string;

    if (!key) {
      output.printError('Key is required');
      return { success: false, exitCode: 1 };
    }

    // Use sql.js directly for consistent data access
    try {
      const { getEntry } = await import('../memory/memory-initializer.js');
      const result = await getEntry({ key, namespace, includeHistory: wantsHistory(ctx) });

      if (!result.success) {
        output.printError(`Failed to retrieve: ${result.error}`);
        return { success: false, exitCode: 1 };
      }

      if (!result.found || !result.entry) {
        output.printWarning(`Key not found: ${key}`);
        return { success: false, exitCode: 1, data: { key, found: false } };
      }

      const entry = result.entry;

      if (ctx.flags.format === 'json') {
        output.printJson(entry);
        return { success: true, data: entry };
      }

      output.writeln();
      output.printBox(
        [
          `Namespace: ${entry.namespace}`,
          `Key: ${entry.key}`,
          `Size: ${entry.content.length} bytes`,
          `Access Count: ${entry.accessCount}`,
          `Tags: ${entry.tags.length > 0 ? entry.tags.join(', ') : 'None'}`,
          `Vector: ${entry.hasEmbedding ? 'Yes' : 'No'}`,
          '',
          output.bold('Value:'),
          entry.content,
        ].join('\n'),
        'Memory Entry',
      );

      return { success: true, data: entry };
    } catch (error) {
      output.printError(
        `Failed to retrieve: ${error instanceof Error ? error.message : 'Unknown error'}`,
      );
      return { success: false, exitCode: 1 };
    }
  },
};

export { searchCommand } from './memory-search.js';
