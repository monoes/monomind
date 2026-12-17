/**
 * `memory kg-cleanup` — roll back the heuristic claims in the knowledge graph
 * (#906). Reports without `--apply`; an apply writes a backup that `--restore`
 * reads back.
 */

import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { output } from '../output.js';
import type { Command, CommandContext, CommandResult } from '../types.js';
import { monomindDir } from '../utils/setup-dir.mjs';
import { validateOrgName } from './org-control.js';

const refused = (message: string): CommandResult => {
  output.printError(message);
  return { success: false, exitCode: 1 };
};

export const kgCleanupMemoryCommand: Command = {
  name: 'kg-cleanup',
  description: 'Roll back heuristic claims in the knowledge graph (dry run unless --apply)',
  options: [
    { name: 'org', description: "An org's graph instead of the project's", type: 'string' },
    {
      name: 'apply',
      description: 'Withdraw the heuristic claims, after writing a backup',
      type: 'boolean',
      default: false,
    },
    { name: 'dry-run', description: 'Only report what would change (default)', type: 'boolean' },
    { name: 'restore', description: 'Undo an apply from its backup file', type: 'string' },
  ],
  examples: [
    { command: 'monomind memory kg-cleanup', description: 'Report on the project graph' },
    {
      command: 'monomind memory kg-cleanup --org growth --apply',
      description: "Clean one org's graph",
    },
    {
      command: 'monomind memory kg-cleanup --org growth --restore <backup file>',
      description: 'Put the claims back',
    },
  ],
  action: async (ctx: CommandContext): Promise<CommandResult> => {
    const apply = ctx.flags.apply === true;
    const restore = ctx.flags.restore as string | undefined;
    if ((apply || restore !== undefined) && ctx.flags.dryRun === true)
      return refused('--dry-run cannot be combined with --apply or --restore');
    if (apply && restore !== undefined) return refused('Pass --apply or --restore, not both');
    if (restore !== undefined && !String(restore).trim())
      return refused('--restore needs the backup file an apply reported');

    const bridge = await import('../memory/memory-bridge.js');
    let org: string | undefined;
    if (ctx.flags.org !== undefined) {
      const valid = validateOrgName(String(ctx.flags.org));
      if (!valid.ok) return valid.result;
      org = valid.name;
    }
    let dbPath: string | undefined;
    let root = bridge.getProjectRoot();
    if (org) {
      const { orgMemoryDbPath, orgMemoryUsable } = await import('../orgrt/org-memory.js');
      root = ctx.cwd || process.cwd();
      dbPath = orgMemoryDbPath(root);
      if (!existsSync(dbPath)) return refused(`No org memory in ${root}`);
      // The bridge swaps a path it rejects for the project store.
      if (!(await orgMemoryUsable(root)))
        return refused(`The org memory store of ${root} cannot be opened from this project`);
    }
    // Under `.monomind/data/`, which is gitignored.
    const backupDir = join(monomindDir(root), 'data', 'kg-cleanup');
    const scope = org ? { org } : undefined;
    const cleanup = await import('../memory/memory-kg-cleanup.js');
    try {
      if (restore !== undefined) {
        // A path is read as typed; a bare name is one of the backup directory's.
        const file = /[\\/]/.test(restore) ? resolve(ctx.cwd || process.cwd(), restore) : restore;
        const res = await cleanup.kgRestoreCleanup({ file, backupDir, scope, dbPath });
        if (ctx.flags.format === 'json') output.printJson(res);
        else if (res.success) output.printSuccess(`Restored ${res.restored} graph rows`);
        else output.printError(`Restore failed after ${res.restored} rows: ${res.error}`);
        return { success: res.success, exitCode: res.success ? 0 : 1, data: res };
      }
      const res = await cleanup.kgCleanupHeuristic({ backupDir, scope, dbPath, apply });
      if (ctx.flags.format === 'json') output.printJson(res);
      else report(res, org);
      return { success: res.success, exitCode: res.success ? 0 : 1, data: res };
    } finally {
      await bridge.shutdownBridge().catch(() => {
        /* best effort */
      });
    }
  },
};

function report(
  res: import('../memory/memory-kg-cleanup.js').KgCleanupResult,
  org: string | undefined,
): void {
  const { nodes, edges } = res;
  output.writeln(
    `${org ? `Org ${org}` : 'Project'} graph, heuristic claims: ` +
      `entities ${nodes.removed} to remove, ${nodes.withdrawn} to keep with other support; ` +
      `relations ${edges.removed} to remove, ${edges.withdrawn} to keep with other support`,
  );
  if (nodes.held)
    output.writeln(`${nodes.held} guessed entities stay: a stated relation still names them`);
  if (res.names.length) output.writeln(`Entities removed: ${res.names.join(', ')}`);
  if (res.nearDuplicates.length) {
    output.writeln(output.bold('Near-duplicate names (nothing merges them):'));
    output.printList(res.nearDuplicates.map((group) => group.join(' / ')));
  }
  if (!res.success) {
    output.printError(`Cleanup incomplete: ${res.error}`);
    for (const failure of res.failures ?? []) output.writeln(`  ${failure}`);
  }
  if (res.backup) {
    output.writeln(`Backup: ${res.backup}`);
    output.writeln(
      `Undo with: monomind memory kg-cleanup${org ? ` --org ${org}` : ''} --restore "${res.backup}"`,
    );
  } else if (!res.applied && nodes.removed + nodes.withdrawn + edges.removed + edges.withdrawn) {
    output.printInfo('Dry run: nothing changed. --apply withdraws these claims.');
  }
}
