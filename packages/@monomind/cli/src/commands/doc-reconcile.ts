import { getProjectRoot } from '../memory/memory-bridge.js';
import { output } from '../output.js';
import type { Command, CommandContext, CommandResult } from '../types.js';

export const reconcileDocCommand: Command = {
  name: 'reconcile',
  description: 'Find and forget indexed documents whose file is gone or now excluded',
  options: [
    {
      name: 'scope',
      short: 's',
      description: 'Knowledge scope (default: shared)',
      type: 'string',
      default: 'shared',
    },
    {
      name: 'global',
      short: 'g',
      description: 'Reconcile the personal cross-project global brain',
      type: 'boolean',
    },
    {
      name: 'apply',
      description: 'Actually forget the stale entries (default: dry run)',
      type: 'boolean',
    },
    {
      name: 'dry-run',
      description: 'Only report the stale entries (default)',
      type: 'boolean',
    },
  ],
  examples: [
    {
      command: 'monomind doc reconcile',
      description: 'Show indexed documents whose file is gone or excluded (changes nothing)',
    },
    { command: 'monomind doc reconcile --apply', description: 'Forget them' },
    {
      command: 'monomind doc reconcile --global --apply',
      description: 'Same, for the personal brain',
    },
  ],
  action: async (ctx: CommandContext): Promise<CommandResult> => {
    const { getKnowledgeRoot, reconcileIndex } = await import('../knowledge/document-pipeline.js');
    const isGlobal = ctx.flags.global === true;
    const scope = isGlobal ? 'global' : String(ctx.flags.scope || 'shared');
    // The scope decides the store — reconciling a `profile:<id>` scope against
    // the project's log swept a store with nothing in it and reported a clean
    // bill of health for the one that was actually asked about.
    const root = getKnowledgeRoot(scope, getProjectRoot());
    const apply = ctx.flags.apply === true;
    if (apply && ctx.flags.dryRun === true) {
      output.printError('Pass --apply or --dry-run, not both');
      return { success: false, exitCode: 1 };
    }

    let report;
    try {
      report = await reconcileIndex(root, { scope, apply });
    } catch (err) {
      // reconcileIndex refuses to run against a missing root or a missing
      // metadata log, because there every indexed file looks deleted. Surface
      // that as a refusal, never as "0 stale entries found".
      output.printError(String(err instanceof Error ? err.message : err));
      return { success: false, exitCode: 1 };
    }

    const stale = report.missing.length + report.excluded.length;
    if (stale === 0 && report.unreadable.length === 0) {
      output.writeln(`Index is consistent — all ${report.scanned} indexed documents still exist.`);
      return { success: true, data: report };
    }

    const list = (entries: string[]) => {
      for (const entry of entries.slice(0, 20)) output.writeln(output.dim(`  ${entry}`));
      if (entries.length > 20) output.writeln(output.dim(`  ... and ${entries.length - 20} more`));
    };
    const count = (n: number) => `${output.highlight(String(n))} of ${report.scanned}`;
    if (report.missing.length) {
      output.writeln(`${count(report.missing.length)} indexed documents no longer exist on disk:`);
      list(report.missing.map((m) => m.filePath));
    }
    if (report.excluded.length) {
      output.writeln(
        `${count(report.excluded.length)} indexed documents are excluded by ignore rules but still searchable:`,
      );
      list(report.excluded.map((m) => `${m.filePath} (${m.excludedBy})`));
      output.writeln(
        output.dim("  To keep one git ignores, name it: 'monomind doc ingest <path>'."),
      );
    }

    if (report.unreadable.length) {
      output.writeln(
        `${count(report.unreadable.length)} indexed documents could not be read at the last ingest; their older text is served marked stale:`,
      );
      list(report.unreadable.map((u) => `${u.filePath}: ${u.reason}`));
    }
    // Unreadable documents are kept: there is nothing here to apply to them.
    if (stale === 0) return { success: true, data: report };

    if (!apply) {
      // Dry run is the default because "the file is missing" also describes an
      // unmounted volume, a checked-out branch, and a partial clone. The user
      // is the one who knows which it is.
      output.writeln('');
      output.writeln(
        output.dim('Nothing was changed. Re-run with --apply to forget these entries.'),
      );
      return { success: true, data: report };
    }

    output.writeln('');
    output.writeln(
      `Forgot ${output.highlight(String(report.removed))} stale ${report.removed === 1 ? 'entry' : 'entries'}.`,
    );
    for (const archive of [report.archivePath, report.excludedArchivePath]) {
      if (archive) {
        output.writeln(output.dim(`  Archived first, and reversible from: ${archive}`));
      }
    }
    output.writeln(
      output.dim(
        '  Chunks are hidden from search immediately; storage is reclaimed on the next full re-index.',
      ),
    );
    return { success: true, data: report };
  },
};
