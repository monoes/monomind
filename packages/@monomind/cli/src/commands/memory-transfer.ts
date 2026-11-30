/**
 * Memory Transfer Commands
 * exportCommand, importCommand
 */

import { output } from '../output.js';
import type { Command, CommandContext, CommandResult } from '../types.js';
import { historyOption, wantsHistory } from './history-flag.js';
import { formatOkf, okfDirName, okfFileName, type ParsedOkf, parseOkf } from './memory-okf.js';

/** The backend returns at most this many rows per list call. */
const EXPORT_PAGE = 10_000;

// Export command
export const exportCommand: Command = {
  name: 'export',
  description: 'Export memory to file',
  options: [
    {
      name: 'output',
      short: 'o',
      description: 'Output file path',
      type: 'string',
      required: true,
    },
    {
      name: 'format',
      short: 'f',
      description: 'Export format (only okf is currently implemented)',
      type: 'string',
      choices: ['okf'],
      default: 'okf',
    },
    {
      name: 'namespace',
      short: 'n',
      description: 'Export specific namespace',
      type: 'string',
    },
    historyOption('Also export knowledge-graph facts that have been closed'),
  ],
  examples: [
    {
      command: 'monomind memory export -o ./backup',
      description: 'Export all as OKF bundle (directory of .md files)',
    },
    {
      command: 'monomind memory export -o ./knowledge -f okf',
      description: 'Export as OKF bundle (directory of .md files)',
    },
  ],
  action: async (ctx: CommandContext): Promise<CommandResult> => {
    const outputPath = ctx.flags.output as string;
    const format = (ctx.flags.format as string) || 'okf';

    if (!outputPath) {
      output.printError('Output path is required. Use --output or -o');
      return { success: false, exitCode: 1 };
    }

    output.printInfo(`Exporting memory to ${outputPath}...`);

    // OKF bundle: native export — directory of .md files with YAML frontmatter
    if (format === 'okf') {
      try {
        const fs = await import('node:fs');
        const path = await import('node:path');
        const { listEntries, getEntry } = await import('../memory/memory-initializer.js');

        const namespace = ctx.flags.namespace as string | undefined;
        const includeHistory = wantsHistory(ctx);
        let written = 0,
          closed = 0,
          expired = 0;
        const errors: string[] = [];
        for (let offset = 0; ; offset += EXPORT_PAGE) {
          // Every row, closed facts included, so that a short page means the end.
          const listed = await listEntries({
            namespace,
            limit: EXPORT_PAGE,
            offset,
            includeHistory: true,
          });
          if (!listed.success) {
            output.printError(`Failed to list entries: ${listed.error}`);
            return { success: false, exitCode: 1 };
          }
          for (const { key, namespace: ns } of listed.entries) {
            const got = await getEntry({ key, namespace: ns, includeHistory });
            if (!got.success) errors.push(`${ns}/${key}: ${got.error}`);
            else if (!got.found || !got.entry) closed++;
            else if (got.entry.expiresAt && got.entry.expiresAt <= Date.now()) expired++;
            else {
              const { content, tags, createdAt, expiresAt } = got.entry;
              const md = formatOkf({
                key,
                namespace: ns,
                content,
                tags,
                timestamp: createdAt,
                expiresAt,
              });
              const dir = path.join(outputPath, okfDirName(ns));
              fs.mkdirSync(dir, { recursive: true });
              fs.writeFileSync(path.join(dir, okfFileName(key)), md, 'utf-8');
              written++;
            }
          }
          if (listed.entries.length < EXPORT_PAGE) break;
        }

        output.printSuccess(`Exported ${written} entries to ${outputPath}`);
        if (closed > 0)
          output.printInfo(
            `Not exported: ${closed} closed knowledge-graph facts (--include-history exports them)`,
          );
        if (expired > 0) output.printInfo(`Not exported: ${expired} expired entries`);
        const failed = errors.length;
        if (failed > 0)
          output.printError(`Failed to export ${failed} entries: ${errors.slice(0, 5).join('; ')}`);
        const data = { written, closed, expired, failed, outputPath };
        return failed ? { success: false, exitCode: 1, data } : { success: true, data };
      } catch (error) {
        output.printError(`OKF export error: ${String(error)}`);
        return { success: false, exitCode: 1 };
      }
    }

    output.printError(
      `Format '${format}' is not yet implemented. Use --format okf (the only supported format).`,
    );
    return { success: false, exitCode: 1 };
  },
};

// Import command
export const importCommand: Command = {
  name: 'import',
  description: 'Import memory from file',
  options: [
    {
      name: 'input',
      short: 'i',
      description: 'Input file path',
      type: 'string',
      required: true,
    },
    {
      name: 'merge',
      short: 'm',
      description: 'Keep existing keys (skip them); --merge=false overwrites them',
      type: 'boolean',
      default: true,
    },
    {
      name: 'namespace',
      short: 'n',
      description: 'Import into specific namespace',
      type: 'string',
    },
  ],
  examples: [
    { command: 'monomind memory import -i ./backup.json', description: 'Import from file' },
    {
      command: 'monomind memory import -i ./data.json -n archive',
      description: 'Import to namespace',
    },
  ],
  action: async (ctx: CommandContext): Promise<CommandResult> => {
    const inputPath = (ctx.flags.input as string) || ctx.args[0];

    if (!inputPath) {
      output.printError('Input path is required. Use --input or -i');
      return { success: false, exitCode: 1 };
    }

    output.printInfo(`Importing memory from ${inputPath}...`);

    // OKF bundle: native import — detect directory of .md files with YAML frontmatter
    const fsCheck = await import('node:fs');
    const isDir = fsCheck.existsSync(inputPath) && fsCheck.statSync(inputPath).isDirectory();
    if (isDir) {
      try {
        const fs = await import('node:fs');
        const path = await import('node:path');
        const { storeEntry } = await import('../memory/memory-initializer.js');

        function findMdFiles(dir: string): string[] {
          const results: string[] = [];
          for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) results.push(...findMdFiles(full));
            else if (entry.name.endsWith('.md')) results.push(full);
          }
          return results;
        }

        const overrideNs = ctx.flags.namespace as string | undefined;
        const merge = ctx.flags.merge ?? true;
        const start = Date.now();

        // One file per entry: a bundle re-exported over an older one holds two
        // files for some keys, and the current format wins.
        const entries = new Map<string, ParsedOkf & { key: string; namespace: string }>();
        let duplicates = 0;
        for (const file of findMdFiles(inputPath).sort()) {
          const parsed = parseOkf(fs.readFileSync(file, 'utf-8'));
          const key = parsed.key || path.basename(file, '.md');
          const namespace = overrideNs || parsed.namespace || path.basename(path.dirname(file));
          const id = JSON.stringify([namespace, key]);
          const seen = entries.get(id);
          if (seen) duplicates++;
          if (!seen || (parsed.current && !seen.current))
            entries.set(id, { ...parsed, key, namespace });
        }

        let imported = 0,
          existing = 0,
          expired = 0;
        const errors: string[] = [];
        for (const { key, namespace, content, tags, expiresAt } of entries.values()) {
          if (expiresAt && expiresAt <= Date.now()) {
            expired++;
            continue;
          }
          const result = await storeEntry({
            key,
            value: content,
            namespace,
            tags,
            expiresAt,
            upsert: !merge,
          });
          if (result.success) imported++;
          else if (result.exists) existing++;
          else errors.push(`${namespace}/${key}: ${result.error}`);
        }

        const failed = errors.length;
        const skipped = existing + expired + duplicates;
        output.printSuccess(`Imported ${imported} entries from ${inputPath}`);
        if (existing > 0)
          output.printInfo(
            `Skipped ${existing} entries that already exist (--merge=false overwrites them)`,
          );
        if (expired > 0) output.printInfo(`Skipped ${expired} expired entries`);
        if (duplicates > 0)
          output.printInfo(`Skipped ${duplicates} files naming an entry another file also names`);
        if (failed > 0)
          output.printError(`Failed to import ${failed} entries: ${errors.slice(0, 5).join('; ')}`);
        output.printInfo(`Duration: ${Date.now() - start}ms`);
        const data = { imported, skipped, existing, expired, duplicates, failed };
        return failed ? { success: false, exitCode: 1, data } : { success: true, data };
      } catch (error) {
        output.printError(`OKF import error: ${String(error)}`);
        return { success: false, exitCode: 1 };
      }
    }

    output.printError(
      `Unsupported import format. Provide a directory of .md files (OKF bundle) for file-based import.`,
    );
    return { success: false, exitCode: 1 };
  },
};
