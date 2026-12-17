import { existsSync, readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { output } from '../output.js';
import type { Command, CommandContext, CommandResult } from '../types.js';
import { formatErrorWithCause } from '../utils/native-error.js';
import { getDbPath } from './monograph-shared.js';

/** Node's `Buffer` cannot hold more than this, so a bigger index cannot be read. */
const MAX_INDEX_BYTES = 2 * 1024 * 1024 * 1024 - 1;

// ── import-scip subcommand ────────────────────────────────────────────────────

export const importScipCommand: Command = {
  name: 'import-scip',
  description:
    'Add compiler-resolved references from a SCIP index (scip-typescript, scip-python, ...) to the graph',
  options: [
    { name: 'path', short: 'p', type: 'string', description: 'Root path (default: cwd)' },
    {
      name: 'path-prefix',
      type: 'string',
      description:
        'Directory of the root that the index paths are relative to, when the indexer ran in a subdirectory',
    },
    {
      name: 'keep-confidence',
      type: 'boolean',
      description: 'Mark edges the index confirms but leave their confidence as the build set it',
    },
    {
      name: 'dry-run',
      type: 'boolean',
      description: 'Count what would be added and confirmed, and write nothing',
    },
  ],
  examples: [
    {
      command: 'monomind monograph import-scip index.scip',
      description: 'Import the index `scip-typescript index` wrote',
    },
    {
      command: 'monomind monograph import-scip index.scip --dry-run',
      description: 'See what the index would change',
    },
  ],
  action: async (ctx: CommandContext): Promise<CommandResult> => {
    const file = ctx.args[0];
    if (!file) {
      output.printError('Usage: monomind monograph import-scip <index.scip> [--dry-run]');
      return { success: false, exitCode: 1 };
    }
    const root = resolve((ctx.flags.path as string | undefined) ?? process.cwd());
    const dbPath = getDbPath(root);
    if (!existsSync(dbPath)) {
      output.printWarning('No knowledge graph found. Run: monomind monograph build');
      return { success: false, exitCode: 1 };
    }
    const indexPath = resolve(ctx.cwd, file);
    if (!existsSync(indexPath) || !statSync(indexPath).isFile()) {
      output.printError(`No such file: ${indexPath}`);
      return { success: false, exitCode: 1 };
    }
    if (statSync(indexPath).size > MAX_INDEX_BYTES) {
      output.printError('The index is larger than 2 GiB, which this import cannot read.');
      return { success: false, exitCode: 1 };
    }

    const { openDb, closeDb, importScip, ScipDecodeError } = await import('@monoes/monograph');
    const db = openDb(dbPath, { fileMustExist: true });
    try {
      const dryRun = ctx.flags['dry-run'] === true;
      const report = importScip(db, readFileSync(indexPath), {
        pathPrefix: ctx.flags['path-prefix'] as string | undefined,
        upgrade: ctx.flags['keep-confidence'] !== true,
        dryRun,
      });
      output.writeln(
        output.bold(
          `SCIP import from ${report.tool}${dryRun ? ' (dry run, nothing written)' : ''}`,
        ),
      );
      output.printList([
        `documents: ${report.documents} read, ${report.documentsNotInGraph} not in the graph`,
        `references read: ${report.references} (${report.pairs} distinct holder-to-definition pairs)`,
        `new REFERENCES edges: ${report.added}${report.replaced ? ` (${report.replaced} of an earlier import replaced)` : ''}`,
        `existing edges confirmed: ${report.confirmed} (${report.upgraded} raised to confidence 0.95)`,
        `edges of the build between indexed files that the index does not match: ${report.unconfirmed}`,
        `not added, held by no symbol of the file: ${report.fileLevelSkipped}`,
        `not placed: ${report.unresolvedSymbol} local or external symbols, ${report.unresolvedDefinition} definitions with no graph node`,
      ]);
      if (report.documents > 0 && report.documentsNotInGraph === report.documents) {
        output.printWarning(
          'No document of the index is in the graph. Check the root, or pass --path-prefix.',
        );
      }
      return { success: true };
    } catch (err) {
      if (err instanceof ScipDecodeError) {
        output.printError(`${err.message}. Nothing was written.`);
      } else if (/SQLITE_BUSY|database is locked/i.test(String(err))) {
        output.printError('A build holds the graph. Run the import again when it has finished.');
      } else {
        output.printError(formatErrorWithCause(err));
      }
      return { success: false, exitCode: 1 };
    } finally {
      closeDb(db);
    }
  },
};
