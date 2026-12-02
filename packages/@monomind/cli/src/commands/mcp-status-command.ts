/**
 * `monomind mcp status`. Split from mcp-lifecycle.ts.
 *
 * @module @monomind/cli/commands/mcp-status-command
 */

import { getMCPServerStatus, type MCPServerStatus } from '../mcp-server.js';
import { output } from '../output.js';
import type { Command, CommandContext, CommandResult } from '../types.js';

/**
 * Format uptime for display
 */
function formatUptime(seconds: number): string {
  if (seconds < 60) {
    return `${seconds}s`;
  }
  if (seconds < 3600) {
    const mins = Math.floor(seconds / 60);
    const secs = seconds % 60;
    return `${mins}m ${secs}s`;
  }
  const hours = Math.floor(seconds / 3600);
  const mins = Math.floor((seconds % 3600) / 60);
  return `${hours}h ${mins}m`;
}

/** Servers of other projects (or other sessions of this one), one line each. */
function printOtherServers(status: MCPServerStatus): void {
  const others = (status.servers ?? []).filter((s) => s.pid !== status.pid);
  if (others.length === 0) return;
  output.writeln();
  output.writeln(output.bold('Other MCP servers'));
  for (const s of others) {
    const where = s.transport && s.transport !== 'stdio' ? `${s.transport}:${s.port}` : 'stdio';
    output.writeln(`  PID ${s.pid}  ${where}  ${s.cwd ?? '(project unknown)'}`);
  }
}

// MCP status
export const statusCommand: Command = {
  name: 'status',
  description: 'Show MCP server status',
  action: async (ctx: CommandContext): Promise<CommandResult> => {
    try {
      let status = await getMCPServerStatus();

      // If PID-based check says not running, detect stdio mode.
      // SECURITY/CORRECTNESS: must NOT use a TTY heuristic here — any
      // non-interactive invocation (piped, CI, scripted) has
      // `!process.stdin.isTTY === true`, which previously reported
      // "running" even when nothing was actually running. Only the
      // explicit stdio-transport env var counts as a real signal.
      if (!status.running) {
        const envTransport = process.env.MONOMIND_MCP_TRANSPORT;
        if (envTransport === 'stdio') {
          status = {
            running: true,
            pid: process.pid,
            transport: 'stdio',
          };
        }
      }

      if (ctx.flags.format === 'json') {
        output.printJson(status);
        return { success: true, data: status };
      }

      output.writeln();
      output.writeln(output.bold('MCP Server Status'));
      output.writeln();

      if (!status.running) {
        output.printTable({
          columns: [
            { key: 'metric', header: 'Metric', width: 20 },
            { key: 'value', header: 'Value', width: 20, align: 'right' },
          ],
          data: [{ metric: 'Status', value: output.error('Stopped') }],
        });

        printOtherServers(status);
        output.writeln();
        output.writeln(output.dim('Run "monomind mcp start" to start the server'));
        return { success: true, data: status };
      }

      const displayData: Array<{ metric: string; value: unknown }> = [
        { metric: 'Status', value: output.success('Running') },
        { metric: 'PID', value: status.pid },
        { metric: 'Transport', value: status.transport },
      ];

      // Only show host/port for non-stdio transports
      if (status.transport !== 'stdio') {
        displayData.push({ metric: 'Host', value: status.host });
        displayData.push({ metric: 'Port', value: status.port });
      }

      if (status.uptime !== undefined) {
        displayData.push({ metric: 'Uptime', value: formatUptime(status.uptime) });
      }

      if (status.startedAt) {
        displayData.push({ metric: 'Started At', value: status.startedAt });
      }

      if (status.health) {
        displayData.push({
          metric: 'Health',
          value: status.health.healthy
            ? output.success('Healthy')
            : output.error(status.health.error || 'Unhealthy'),
        });

        if (status.health.metrics) {
          for (const [key, value] of Object.entries(status.health.metrics)) {
            displayData.push({
              metric: `  ${key}`,
              value: String(value),
            });
          }
        }
      }

      output.printTable({
        columns: [
          { key: 'metric', header: 'Metric', width: 20 },
          { key: 'value', header: 'Value', width: 25, align: 'right' },
        ],
        data: displayData,
      });
      printOtherServers(status);

      return { success: true, data: status };
    } catch (error) {
      output.printError(`Failed to get status: ${(error as Error).message}`);
      return { success: false, exitCode: 1 };
    }
  },
};
