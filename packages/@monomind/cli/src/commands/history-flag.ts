/** The `--include-history` flag of the memory read commands (#905). */

import type { CommandContext, CommandOption } from '../types.js';

export const historyOption = (description: string): CommandOption => ({
  name: 'include-history',
  description,
  type: 'boolean',
  default: false,
});

export const wantsHistory = (ctx: CommandContext): boolean =>
  Boolean(ctx.flags['include-history'] || ctx.flags.includeHistory);
