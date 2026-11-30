/**
 * `memory cleanup` — list what known tests left in the memory stores and the
 * project (#909). Nothing is deleted without `--apply`, which removes the
 * listed rows only; directories are reported for the user to remove.
 */

import { output } from '../output.js';
import type { Command, CommandContext, CommandResult } from '../types.js';

const PAGE = 1_000;

interface ArtefactRow {
  store: string;
  namespace: string;
  key: string;
  reason: string;
  id: string;
  dbPath?: string;
}

async function findRows(cwd: string): Promise<ArtefactRow[]> {
  const { listMemoryStores } = await import('../memory/embedding-coverage.js');
  const { bridgeListEntries } = await import('../memory/memory-bridge.js');
  const { ARTEFACT_NAMESPACES, testArtefactReason } = await import('../memory/test-artefacts.js');
  const rows: ArtefactRow[] = [];
  for (const { name: store, dbPath } of listMemoryStores(cwd)) {
    for (const namespace of ARTEFACT_NAMESPACES) {
      for (let offset = 0; ; offset += PAGE) {
        const page = await bridgeListEntries({ namespace, dbPath, limit: PAGE, offset });
        if (!page) throw new Error(`memory store unavailable: ${store}`);
        for (const { id, key, content } of page.entries) {
          const reason = testArtefactReason(namespace, key, content);
          if (reason) rows.push({ store, namespace, key, reason, id, dbPath });
        }
        if (page.entries.length < PAGE) break;
      }
    }
  }
  return rows;
}

export const cleanupMemoryCommand: Command = {
  name: 'cleanup',
  description: 'List rows and directories known tests left behind (dry run unless --apply)',
  options: [
    {
      name: 'apply',
      description: 'Delete the listed rows (directories are never deleted)',
      type: 'boolean',
      default: false,
    },
    { name: 'dry-run', description: 'Only list what would be deleted (default)', type: 'boolean' },
  ],
  examples: [
    { command: 'monomind memory cleanup', description: 'List test artefacts' },
    { command: 'monomind memory cleanup --apply', description: 'Delete the listed rows' },
  ],
  action: async (ctx: CommandContext): Promise<CommandResult> => {
    try {
      const apply = ctx.flags.apply === true;
      if (apply && ctx.flags.dryRun === true) {
        output.printError('Pass --apply or --dry-run, not both');
        return { success: false, exitCode: 1 };
      }
      const { bridgeDeleteEntry, getProjectRoot } = await import('../memory/memory-bridge.js');
      const { leftoverTestDirs } = await import('../memory/test-artefacts.js');
      const found = await findRows(ctx.cwd);
      const directories = leftoverTestDirs(getProjectRoot());

      let deleted = 0;
      if (apply) {
        for (const { id, namespace, dbPath } of found) {
          const result = await bridgeDeleteEntry({ id, namespace, dbPath });
          if (result?.deleted) deleted++;
        }
      }
      const rows = found.map(({ id: _id, dbPath: _dbPath, ...row }) => row);
      const data = { applied: apply, rows, deleted, directories };
      const success = !apply || deleted === found.length;

      if (ctx.flags.format === 'json') {
        output.printJson(data);
        return { success, exitCode: success ? 0 : 1, data };
      }

      if (!rows.length && !directories.length) {
        output.printSuccess('No known test artefacts found');
        return { success: true, data };
      }
      if (rows.length) {
        output.printTable({
          columns: [
            { key: 'store', header: 'Store', width: 10 },
            { key: 'key', header: 'Key', width: 44 },
            { key: 'reason', header: 'Reason', width: 60 },
          ],
          data: rows,
        });
      }
      if (directories.length) {
        output.writeln(output.bold('Leftover test directories (remove them yourself):'));
        output.printList(directories);
      }
      if (apply) output.printInfo(`Deleted ${deleted} of ${rows.length} rows`);
      else if (rows.length) {
        output.printInfo(`Dry run: nothing deleted. --apply deletes these ${rows.length} rows.`);
      }
      return { success, exitCode: success ? 0 : 1, data };
    } catch (error) {
      output.printError(
        `Cleanup failed: ${error instanceof Error ? error.message : 'Unknown error'}`,
      );
      return { success: false, exitCode: 1 };
    }
  },
};
