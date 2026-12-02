/**
 * Memory Transfer Commands
 * exportCommand, importCommand
 */

import {
  declaresVersion,
  insideBundle,
  linkText,
  RESERVED_FILES,
  uriPath,
  writeBundleFile,
  writeBundleIndex,
} from '../knowledge/okf-format.js';
import { output } from '../output.js';
import type { Command, CommandContext, CommandResult } from '../types.js';
import { historyOption, wantsHistory } from './history-flag.js';
import {
  deprecateExported,
  formatOkf,
  isRulesNamespace,
  isStatedFact,
  KEPT_FRONTMATTER,
  okfDirName,
  okfFileName,
  type ParsedOkf,
  parseOkf,
} from './memory-okf.js';

/** The backend returns at most this many rows per list call. */
const EXPORT_PAGE = 10_000;

/** The bundle's root index: its version and a directory per namespace. */
async function writeMemoryIndex(outputPath: string): Promise<void> {
  const fs = await import('node:fs');
  const namespaces = fs
    .readdirSync(outputPath, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
    .map((e) => `* [${linkText(e.name)}](${uriPath(e.name)}/)`)
    .sort();
  writeBundleIndex(
    outputPath,
    {
      title: 'Monomind memory bundle',
      description: 'Memory entries exported from Monomind, one directory per namespace.',
    },
    ['# Namespaces', '', ...namespaces, ''].join('\n'),
  );
}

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
        const { listEntries, getEntry } = await import('../memory/memory-initializer.js');

        const namespace = ctx.flags.namespace as string | undefined;
        const includeHistory = wantsHistory(ctx);
        let written = 0,
          closed = 0,
          deprecated = 0,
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
            else if (got.expired) expired++;
            else if (!got.found || !got.entry) {
              closed++;
              if (deprecateExported(outputPath, ns, key)) deprecated++;
            } else {
              const { content, tags, createdAt, updatedAt, expiresAt, metadata } =
                got.entry as typeof got.entry & { metadata?: Record<string, unknown> };
              const md = formatOkf({
                key,
                namespace: ns,
                content,
                tags,
                timestamp: updatedAt || createdAt,
                expiresAt,
                metadata,
              });
              try {
                writeBundleFile(outputPath, `${okfDirName(ns)}/${okfFileName(key)}`, md);
                written++;
              } catch (error) {
                errors.push(`${ns}/${key}: ${String(error)}`);
              }
            }
          }
          if (listed.entries.length < EXPORT_PAGE) break;
        }
        if (written + deprecated > 0) await writeMemoryIndex(outputPath);

        output.printSuccess(`Exported ${written} entries to ${outputPath}`);
        if (closed > 0)
          output.printInfo(
            `Not exported: ${closed} closed knowledge-graph facts (--include-history exports them)`,
          );
        if (deprecated > 0)
          output.printInfo(`Marked ${deprecated} earlier files of closed facts deprecated`);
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
    {
      name: 'replace-asserted',
      description:
        'With --merge=false, also replace the text of asserted knowledge-graph facts (skipped otherwise)',
      type: 'boolean',
      default: false,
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
        const { storeEntry, getEntry } = await import('../memory/memory-initializer.js');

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
        const replaceAsserted = ctx.flags['replace-asserted'] === true;
        const start = Date.now();

        // One file per entry: a bundle re-exported over an older one holds two
        // files for some keys, and the newer format wins. Between two of one
        // format, the one that is not current does.
        const entries = new Map<string, ParsedOkf & { key: string; namespace: string }>();
        const declared = declaresVersion(inputPath);
        const errors: string[] = [];
        let duplicates = 0,
          outside = 0;
        for (const file of findMdFiles(inputPath).sort()) {
          if (!insideBundle(inputPath, file)) {
            outside++;
            continue;
          }
          let parsed: ParsedOkf;
          try {
            parsed = parseOkf(fs.readFileSync(file, 'utf-8'));
          } catch (error) {
            errors.push(`${file}: ${String(error)}`);
            continue;
          }
          // Listings, logs and (in a 0.3 bundle) dot files hold no entry,
          // unless an earlier export wrote one under such a name.
          const hidden =
            declared &&
            path
              .relative(inputPath, file)
              .split(path.sep)
              .some((part) => part.startsWith('.'));
          if ((RESERVED_FILES.has(path.basename(file)) || hidden) && !parsed.key) continue;
          const key = parsed.key || path.basename(file, '.md');
          const namespace = overrideNs || parsed.namespace || path.basename(path.dirname(file));
          const id = JSON.stringify([namespace, key]);
          const seen = entries.get(id);
          if (seen) duplicates++;
          if (
            !seen ||
            parsed.format > seen.format ||
            (parsed.format === seen.format && parsed.notCurrent)
          )
            entries.set(id, { ...parsed, key, namespace });
        }

        let imported = 0,
          existing = 0,
          expired = 0,
          superseded = 0,
          rules = 0,
          protectedFacts = 0;
        for (const entry of entries.values()) {
          const { key, namespace, content, tags, expiresAt, kept } = entry;
          // A closed or deprecated fact stays hidden: it is not stored.
          if (entry.notCurrent) {
            superseded++;
            continue;
          }
          if (expiresAt && expiresAt <= Date.now()) {
            expired++;
            continue;
          }
          // Rules steer every session: an import never writes them.
          if (isRulesNamespace(namespace)) {
            rules++;
            continue;
          }
          // An overwrite would keep the fact's metadata (what makes it
          // asserted) under new text.
          if (!merge && !replaceAsserted) {
            const stored = await getEntry({ key, namespace });
            const metadata = (stored.entry as { metadata?: Record<string, unknown> } | undefined)
              ?.metadata;
            if (stored.found && isStatedFact(namespace, metadata)) {
              protectedFacts++;
              continue;
            }
          }
          const result = await storeEntry({
            key,
            value: content,
            namespace,
            tags,
            expiresAt,
            upsert: !merge,
            // An overwrite also drops what an earlier file had kept.
            ...(kept || !merge ? { metadata: { [KEPT_FRONTMATTER]: kept } } : {}),
          });
          if (result.success) imported++;
          else if (result.exists) existing++;
          else errors.push(`${namespace}/${key}: ${result.error}`);
        }

        const failed = errors.length;
        const skipped = existing + expired + duplicates + superseded + rules + protectedFacts;
        output.printSuccess(`Imported ${imported} entries from ${inputPath}`);
        if (existing > 0)
          output.printInfo(
            `Skipped ${existing} entries that already exist (--merge=false overwrites them)`,
          );
        if (expired > 0) output.printInfo(`Skipped ${expired} expired entries`);
        if (superseded > 0)
          output.printInfo(`Skipped ${superseded} entries that are deprecated or not current`);
        if (rules > 0)
          output.printInfo(
            `Skipped ${rules} entries in the rules namespace: an import never writes it`,
          );
        if (protectedFacts > 0)
          output.printInfo(
            `Skipped ${protectedFacts} asserted knowledge-graph facts that --merge=false would reword (--replace-asserted replaces them)`,
          );
        if (outside > 0)
          output.printInfo(`Skipped ${outside} files that are not inside the bundle`);
        if (duplicates > 0)
          output.printInfo(`Skipped ${duplicates} files naming an entry another file also names`);
        if (failed > 0)
          output.printError(`Failed to import ${failed} entries: ${errors.slice(0, 5).join('; ')}`);
        output.printInfo(`Duration: ${Date.now() - start}ms`);
        const data = {
          imported,
          skipped,
          existing,
          expired,
          duplicates,
          superseded,
          rules,
          protectedFacts,
          outside,
          failed,
        };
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
