import { callMCPTool, MCPClientError } from '../mcp-client.js';
import { output } from '../output.js';
import type { Command, CommandContext, CommandResult } from '../types.js';

// Current subcommand
export const currentCommand: Command = {
  name: 'current',
  description: 'Show current active session',
  action: async (ctx: CommandContext): Promise<CommandResult> => {
    try {
      // Shape session_info really returns (mcp-tools/session-tools-query.ts):
      // the most recently saved session, or {sessionId, error} when none is.
      const result = await callMCPTool<{
        sessionId: string | null;
        name?: string;
        savedAt?: string;
        stats?: { agents?: number; tasks?: number; memoryEntries?: number };
        error?: string;
      }>('session_info', { includeStats: true });

      if (result.error) {
        output.printError(result.error);
        output.printInfo('Save a session with "monomind session save"');
        return { success: false, exitCode: 1 };
      }

      if (ctx.flags.format === 'json') {
        output.printJson(result);
        return { success: true, data: result };
      }

      output.writeln();
      output.writeln(output.bold('Current Session'));
      output.writeln();

      output.printTable({
        columns: [
          { key: 'property', header: 'Property', width: 18 },
          { key: 'value', header: 'Value', width: 35 },
        ],
        data: [
          { property: 'Session ID', value: result.sessionId },
          { property: 'Name', value: result.name || '-' },
          {
            property: 'Saved',
            value: result.savedAt ? new Date(result.savedAt).toLocaleString() : '-',
          },
          { property: 'Agents', value: result.stats?.agents ?? 0 },
          { property: 'Tasks', value: result.stats?.tasks ?? 0 },
          { property: 'Memory Entries', value: result.stats?.memoryEntries ?? 0 },
        ],
      });

      return { success: true, data: result };
    } catch (error) {
      if (error instanceof MCPClientError) {
        output.printWarning('No active session');
        output.printInfo('Start a session with "monomind start"');
        return { success: true, data: { active: false } };
      }
      output.printError(`Unexpected error: ${String(error)}`);
      return { success: false, exitCode: 1 };
    }
  },
};
