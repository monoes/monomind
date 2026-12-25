/**
 * CLI Deps Command
 * Installs the heavy dependencies monomind otherwise installs on first use
 * (#428), for the operator to run outside any org role (#559): inside a
 * role ~/.monomind/deps is read-only.
 */

import { loadClaudeSdk } from '../orgrt/claude-sdk.js';
import { roleContextMarker } from '../orgrt/org-signature.js';
import { output } from '../output.js';
import type { Command, CommandContext, CommandResult } from '../types.js';
import { isOffline, offlineErrorMessage } from '../utils/offline.mjs';
import {
  depsRoot,
  type EnsureOptions,
  ensureOptionalDependency,
  OPTIONAL_DEPENDENCIES,
} from '../utils/optional-deps.js';

const SDKS = {
  claude: {
    name: '@anthropic-ai/claude-agent-sdk',
    load: (opts: EnsureOptions): Promise<unknown> => loadClaudeSdk(undefined, opts),
  },
  opencode: {
    name: '@opencode-ai/sdk',
    load: (opts: EnsureOptions): Promise<unknown> =>
      ensureOptionalDependency('@opencode-ai/sdk', opts),
  },
} as const;

const installCommand: Command = {
  name: 'install',
  description: `Install the pinned Claude Agent SDK, or with "opencode" the OpenCode SDK, into ${depsRoot()} (run outside any org role)`,
  action: async (ctx: CommandContext): Promise<CommandResult> => {
    const which = ctx.args[0] ?? 'claude';
    if (!Object.hasOwn(SDKS, which)) {
      const message = `Unknown runtime "${which}": use claude (the default) or opencode.`;
      output.printError(message);
      return { success: false, exitCode: 1, message };
    }
    const sdk = SDKS[which as keyof typeof SDKS];
    if (isOffline()) {
      const message = offlineErrorMessage('install dependencies');
      output.printError(message);
      return { success: false, exitCode: 1, message };
    }
    const marker = roleContextMarker(process.env);
    if (marker) {
      output.printError(
        `This runs inside an org role (${marker} is set), where ${depsRoot()} is read-only. ` +
          `Run \`monomind deps install${ctx.args[0] ? ` ${which}` : ''}\` in your own terminal, outside the org.`,
      );
      return { success: false, exitCode: 1 };
    }
    try {
      // An explicit request: MONOMIND_NO_AUTO_INSTALL only stops automatic installs.
      await sdk.load({ requested: true, intoCache: true });
    } catch (e) {
      output.printError(e instanceof Error ? e.message : String(e));
      return { success: false, exitCode: 1 };
    }
    output.printSuccess(
      `${sdk.name}@${OPTIONAL_DEPENDENCIES[sdk.name].version} is installed and verified in ${depsRoot()}.`,
    );
    return { success: true };
  },
};

export const depsCommand: Command = {
  name: 'deps',
  description: 'Install the heavy dependencies monomind otherwise installs on first use',
  subcommands: [installCommand],
  examples: [
    {
      command: 'monomind deps install',
      description:
        'Install the Claude Agent SDK that org roles and `agent exec --runtime claude` use',
    },
    {
      command: 'monomind deps install opencode',
      description: 'Install the OpenCode SDK that the opencode runtime uses',
    },
  ],
  action: async (): Promise<CommandResult> => {
    output.writeln('Subcommands:');
    output.printList([`install - ${installCommand.description}`]);
    return { success: true };
  },
};

export default depsCommand;
