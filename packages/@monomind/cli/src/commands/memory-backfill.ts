/**
 * `memory backfill` — give every entry that should have a vector one (#897).
 */

import { output } from '../output.js';
import type { Command, CommandContext, CommandResult } from '../types.js';

export const backfillCommand: Command = {
  name: 'backfill',
  description:
    'Embed entries stored without a vector, or with one from another model (project, global, profile and org stores)',
  options: [
    {
      name: 'store',
      description: 'Only this store: project, global, org or profile:<id> (default: all)',
      type: 'string',
    },
    {
      name: 'dry-run',
      description: 'Only report coverage',
      type: 'boolean',
      default: false,
    },
  ],
  examples: [
    { command: 'monomind memory backfill', description: 'Embed whatever is missing' },
    { command: 'monomind memory backfill --dry-run', description: 'Show coverage per store' },
    { command: 'monomind memory backfill --store org', description: 'Only the org store' },
  ],
  action: async (ctx: CommandContext): Promise<CommandResult> => {
    const { listMemoryStores, storeCoverage, backfillStore, describeCoverage } = await import(
      '../memory/embedding-coverage.js'
    );
    const dryRun = ctx.flags.dryRun === true || ctx.flags['dry-run'] === true;
    const only = ctx.flags.store ? String(ctx.flags.store) : undefined;
    const stores = listMemoryStores(ctx.cwd).filter((s) => !only || s.name === only);
    if (!stores.length) {
      if (only) {
        output.printError(`No memory store named '${only}' exists`);
        return { success: false, exitCode: 1 };
      }
      output.writeln('No memory stores yet — nothing to embed.');
      return { success: true, data: { stores: [] } };
    }

    const report: Array<{
      store: string;
      embedded: number;
      failed: number;
      coverage: { total: number; embedded: number };
      error?: string;
    }> = [];
    for (const store of stores) {
      const done = dryRun ? undefined : await backfillStore(store);
      if (done && !done.available) {
        output.printError(
          'No embedding model available — run `monomind download-embeddings`, then backfill again',
        );
        return { success: false, exitCode: 1 };
      }
      const coverage = await storeCoverage(store);
      const error = done?.error ?? coverage.error;
      report.push({
        store: store.name,
        embedded: done?.embedded ?? 0,
        failed: done?.failed ?? 0,
        coverage: { total: coverage.total, embedded: coverage.embedded },
        ...(error ? { error } : {}),
      });
      output.writeln(
        `${output.highlight(store.name)}: ${done ? `added ${done.embedded} vector(s), ` : ''}coverage ${describeCoverage(coverage)}`,
      );
      if (error) output.printWarning(`${store.name}: ${error}`);
    }

    const complete = report.every((r) => !r.error && !r.failed);
    return { success: complete, data: { stores: report }, ...(complete ? {} : { exitCode: 1 }) };
  },
};
