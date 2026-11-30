import { output } from '../output.js';
import type { Command, CommandContext, CommandResult } from '../types.js';

const megabytes = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;

export const gcDocCommand: Command = {
  name: 'gc',
  description: 'Reclaim superseded document versions and other dead rows',
  options: [
    {
      name: 'apply',
      description: 'Delete what the report lists',
      type: 'boolean',
    },
    {
      name: 'dry-run',
      description: 'Only report what would be deleted (default)',
      type: 'boolean',
    },
    {
      name: 'scope',
      short: 's',
      description: 'Which store: shared (this project) or profile:<id>',
      type: 'string',
      default: 'shared',
    },
    {
      name: 'global',
      short: 'g',
      description: 'The personal cross-project global brain',
      type: 'boolean',
    },
  ],
  examples: [
    { command: 'monomind doc gc', description: 'Report what could be reclaimed' },
    { command: 'monomind doc gc --apply', description: 'Reclaim it' },
    { command: 'monomind doc gc --global --apply', description: 'Same for the global brain' },
  ],
  action: async (ctx: CommandContext): Promise<CommandResult> => {
    const apply = ctx.flags.apply === true;
    if (apply && (ctx.flags.dryRun === true || ctx.flags['dry-run'] === true)) {
      output.printError('Pass --apply or --dry-run, not both');
      return { success: false, exitCode: 1 };
    }
    const scope = ctx.flags.global === true ? 'global' : String(ctx.flags.scope || 'shared');
    const { collectGarbage } = await import('../knowledge/document-gc.js');

    try {
      const report = await collectGarbage({ scope, apply });
      const { orphans } = report;
      if (report.documentsSkipped) {
        output.printWarning(`Document chunks left untouched: ${report.documentsSkipped}`);
      }
      output.writeln(output.bold(apply ? 'Reclaimed' : 'Would reclaim (dry run)'));
      output.printList([
        `${report.supersededRows} superseded chunk(s) of ${report.supersededVersions} document version(s)`,
        `${orphans.fts} orphan full-text row(s), ${orphans.embeddings} orphan vector(s), ${orphans.tags} orphan tag(s)`,
        `unused ANN cache: ${megabytes(report.annCacheBytes)}`,
      ]);
      if (report.dotDirRecords.length) {
        output.writeln(
          `  ${apply ? 'Forgot' : 'Would forget'} ${report.dotDirRecords.length} document(s) in dot directories (the files stay on disk):`,
        );
        for (const file of report.dotDirRecords.slice(0, 20)) {
          output.writeln(output.dim(`    ${file}`));
        }
        if (report.dotDirRecords.length > 20) {
          output.writeln(output.dim(`    ... and ${report.dotDirRecords.length - 20} more`));
        }
        if (report.dotDirArchive) {
          output.writeln(
            output.dim(
              `    Archived to ${report.dotDirArchive}; their rows are deleted by the next run.`,
            ),
          );
        }
      }
      if (report.excludedDocuments.length) {
        output.printWarning(
          `${report.excludedDocuments.length} indexed document(s) are excluded by ignore rules and still searchable ('monomind doc reconcile --apply' forgets them):`,
        );
        for (const m of report.excludedDocuments.slice(0, 20)) {
          output.writeln(output.dim(`    ${m.filePath} (${m.excludedBy})`));
        }
        if (report.excludedDocuments.length > 20) {
          output.writeln(output.dim(`    ... and ${report.excludedDocuments.length - 20} more`));
        }
      }
      if (report.keptRecentRows) {
        output.writeln(
          output.dim(
            `  Kept ${report.keptRecentRows} uncommitted chunk(s) written in the last hour.`,
          ),
        );
      }
      if (report.keptForeignRows) {
        output.writeln(
          output.dim(
            `  Kept ${report.keptForeignRows} chunk(s) that another knowledge base may own.`,
          ),
        );
      }
      if (report.reclaimError) {
        output.printWarning(
          `Rows are deleted, but the database file was not shrunk: ${report.reclaimError}`,
        );
      }
      output.writeln(
        apply
          ? `Database: ${megabytes(report.dbBytesBefore)} → ${megabytes(report.dbBytesAfter)}`
          : output.dim('  Nothing was changed. Re-run with --apply to delete.'),
      );
      return { success: true, data: report };
    } catch (error) {
      output.printError(`doc gc failed: ${error instanceof Error ? error.message : error}`);
      return { success: false, exitCode: 1 };
    }
  },
};
