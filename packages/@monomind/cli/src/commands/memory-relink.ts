/**
 * Memory Relink Command — give a renamed or moved project its store back.
 */

import { output } from '../output.js';
import type { Command, CommandContext, CommandResult } from '../types.js';

export const relinkCommand: Command = {
  name: 'relink',
  description: 'Re-link a renamed or moved project to its memory store (lists candidates)',
  options: [
    {
      name: 'from',
      description: 'Store directory under ~/.monomind/projects to use for this project',
      type: 'string',
    },
    {
      name: 'force',
      description: "Set this project's current store aside even when it holds entries",
      type: 'boolean',
      default: false,
    },
  ],
  examples: [
    { command: 'monomind memory relink', description: 'List stores that may be this project’s' },
    {
      command: 'monomind memory relink --from ~/.monomind/projects/old-name-0123456789abcdef',
      description: 'Use that store for this project',
    },
  ],
  action: async (ctx: CommandContext): Promise<CommandResult> => {
    const { findRelinkCandidates, relinkStore } = await import('../memory/memory-store-link.js');
    const from = ctx.flags.from as string | undefined;

    if (!from) {
      const { currentDir, candidates } = findRelinkCandidates();
      output.writeln(`This project's store: ${currentDir}`);
      if (!candidates.length) {
        output.writeln('No other store belongs to a missing directory or to this one.');
      }
      for (const c of candidates) {
        output.writeln(
          `  ${c.dir}  last used from ${c.origin}, ${new Date(c.updatedAt).toISOString().slice(0, 10)} (${c.match})`,
        );
      }
      if (candidates.length)
        output.writeln('Re-link one with: monomind memory relink --from <dir>');
      return { success: true, data: candidates };
    }

    try {
      const result = relinkStore(from, { force: ctx.flags.force === true });
      output.printSuccess(`${result.from} is now this project's store (${result.to})`);
      if (result.setAside) {
        output.writeln(`The store this project had is kept at ${result.setAside}`);
      }
      output.writeln(
        'Restart running MCP servers, then run `monomind doc ingest <paths>` so documents are listed under their new paths.',
      );
      return { success: true, data: result };
    } catch (error) {
      output.printError(error instanceof Error ? error.message : String(error));
      return { success: false, exitCode: 1 };
    }
  },
};
