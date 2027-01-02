/**
 * CLI MCP lifecycle subcommands: start, stop, status, restart.
 * Split from mcp.ts.
 *
 * @module @monomind/cli/commands/mcp-lifecycle
 */

import { hasTool, listMCPTools } from '../mcp-client.js';
import { isMonomindMcpServer } from '../mcp-pid-owner.js';
import { getMCPServerStatus, getServerManager, type MCPServerOptions } from '../mcp-server.js';
import { isProjectRecord } from '../mcp-server-process.js';
import { KNOWN_TOOLSETS, listToolsForToolsets, parseToolsets } from '../mcp-toolsets.js';
import { output } from '../output.js';
import { confirm } from '../prompt.js';
import type { Command, CommandContext, CommandResult } from '../types.js';
import { checkNodeEngineFloor, formatNodeVersionMessage } from '../utils/node-version.mjs';

/** Maximum length of `--tools` / `--toolsets` values; rejected loudly rather than truncated. */
export const MAX_MCP_TOOLS_FLAG_LENGTH = 32_768;
const MAX_MCP_TOOLSETS_FLAG_LENGTH = 2_048;

// Start MCP server
export const startCommand: Command = {
  name: 'start',
  description: 'Start MCP server',
  options: [
    {
      name: 'port',
      short: 'p',
      description: 'Server port',
      type: 'number',
      default: 3000,
    },
    {
      // No `short: 'h'` here on purpose: it is the only place in the entire
      // CLI that reassigned '-h', and the parser's buildScopedAliases()
      // deliberately lets a resolved command's own short flags shadow global
      // ones (so subcommands can reuse letters like -t) — which meant
      // `monomind mcp start -h` silently set --host instead of showing help,
      // the universal meaning of -h in virtually every CLI. --host is still
      // available by its long form.
      name: 'host',
      description: 'Server host',
      type: 'string',
      default: 'localhost',
    },
    {
      name: 'transport',
      short: 't',
      description: 'Transport type (stdio, http, websocket)',
      type: 'string',
      default: 'stdio',
      choices: ['stdio', 'http', 'websocket'],
    },
    {
      name: 'tools',
      description: 'Only expose these tools (comma-separated names, or "all")',
      type: 'string',
      default: 'all',
    },
    {
      name: 'toolsets',
      description:
        'Composable toolsets to expose (comma-separated: graph,memory,knowledge,orgs,mesh,pick,design,browser,github,security,all)',
      type: 'string',
    },
    {
      name: 'read-only',
      description: 'Expose only read-only tools and block mutating tool calls',
      type: 'boolean',
      default: false,
    },
    {
      name: 'daemon',
      short: 'd',
      description: 'Run as background daemon',
      type: 'boolean',
      default: false,
    },
    {
      name: 'force',
      short: 'f',
      description: 'Force restart (kill existing server first)',
      type: 'boolean',
      default: false,
    },
  ],
  examples: [
    { command: 'monomind mcp start', description: 'Start with defaults (stdio)' },
    { command: 'monomind mcp start -p 8080 -t http', description: 'Start HTTP server' },
    { command: 'monomind mcp start -d', description: 'Start as daemon' },
    { command: 'monomind mcp start -f', description: 'Force restart (kill existing)' },
    { command: 'monomind mcp start --tools pick,system_info', description: 'Expose two tools' },
  ],
  action: async (ctx: CommandContext): Promise<CommandResult> => {
    const rawPort = (ctx.flags.port as number) ?? 3000;
    const port =
      Number.isFinite(rawPort) && rawPort >= 1 && rawPort <= 65535 ? Math.floor(rawPort) : 3000;
    const rawHost = (ctx.flags.host as string) ?? 'localhost';
    // Cap host length and reject control chars to prevent injection
    const host =
      typeof rawHost === 'string' ? rawHost.slice(0, 253).replace(/[\x00-\x1f]/g, '') : 'localhost';
    const transport = (ctx.flags.transport as 'stdio' | 'http' | 'websocket') ?? 'stdio';
    // On stdio, stdout is the JSON-RPC stream: human output goes to stderr.
    if (transport === 'stdio') output.setOutputStream(process.stderr);

    const nodeCheck = checkNodeEngineFloor();
    if (!nodeCheck.ok) {
      output.printError(
        formatNodeVersionMessage(
          nodeCheck,
          'to start the MCP server (requires native module better-sqlite3)',
        ),
      );
      return { success: false, exitCode: 1 };
    }

    const rawTools = ctx.flags.tools;
    const tools = Array.isArray(rawTools)
      ? rawTools.map(String).join(',')
      : typeof rawTools === 'string' && rawTools
        ? rawTools
        : 'all';
    if (tools.length > MAX_MCP_TOOLS_FLAG_LENGTH) {
      output.printError(
        `--tools exceeds maximum length (${MAX_MCP_TOOLS_FLAG_LENGTH} characters); use --toolsets instead`,
      );
      return { success: false, exitCode: 1 };
    }
    const toolList =
      tools === 'all'
        ? undefined
        : tools
            .split(',')
            .map((t) => t.trim())
            .filter(Boolean);
    const rawToolsets = ctx.flags.toolsets;
    const rawToolsetsText =
      rawToolsets === undefined
        ? undefined
        : Array.isArray(rawToolsets)
          ? rawToolsets.map(String).join(',')
          : String(rawToolsets);
    if (rawToolsetsText !== undefined && rawToolsetsText.length > MAX_MCP_TOOLSETS_FLAG_LENGTH) {
      output.printError(
        `--toolsets exceeds maximum length (${MAX_MCP_TOOLSETS_FLAG_LENGTH} characters)`,
      );
      return { success: false, exitCode: 1 };
    }
    // A valueless or empty --toolsets is an error below, not "no restriction".
    const parsedToolsets =
      rawToolsetsText === undefined ? undefined : parseToolsets(rawToolsetsText);
    const readOnly = Boolean(ctx.flags['read-only'] ?? ctx.flags.readOnly ?? false);
    const daemon = (ctx.flags.daemon as boolean) ?? false;
    const force = (ctx.flags.force as boolean) ?? false;

    if (
      parsedToolsets &&
      (parsedToolsets.toolsets.length === 0 || parsedToolsets.unknown.length > 0)
    ) {
      output.printError(
        parsedToolsets.unknown.length > 0
          ? `Unknown toolset${parsedToolsets.unknown.length > 1 ? 's' : ''} in --toolsets: ${parsedToolsets.unknown.join(', ')}`
          : '--toolsets needs comma-separated toolset names',
      );
      output.writeln(output.dim(`Available toolsets: ${KNOWN_TOOLSETS.join(', ')}`));
      return { success: false, exitCode: 1 };
    }

    if (toolList) {
      const unknown: string[] = [];
      for (const name of toolList) if (!(await hasTool(name))) unknown.push(name);
      if (toolList.length === 0 || unknown.length > 0) {
        output.printError(
          toolList.length === 0
            ? '--tools needs tool names (comma-separated) or "all"'
            : `Unknown tool${unknown.length > 1 ? 's' : ''} in --tools: ${unknown.join(', ')}`,
        );
        output.writeln(output.dim('List the tool names with: monomind mcp tools'));
        return { success: false, exitCode: 1 };
      }
    }

    output.writeln();
    output.printInfo('Starting MCP Server...');
    output.writeln();

    // Check if this project's server is already running. A stdio start skips
    // this: a stdio server belongs to the client that spawned it, so another
    // one (say, a second Claude Code session) is not ours to restart. It used
    // to be SIGKILLed here, taking that session's tools down with it.
    const existingStatus =
      transport === 'stdio' ? { running: false, pid: undefined } : await getMCPServerStatus();
    const isSelfDetected = existingStatus.pid === process.pid;
    if (existingStatus.running && !isSelfDetected) {
      // Check health unless --force is specified
      const shouldForceRestart = force;

      if (!shouldForceRestart) {
        // Verify the server is actually healthy/responsive
        const manager = getServerManager();
        const health = await manager.checkHealth();

        if (health.healthy) {
          output.printWarning(`MCP Server already running (PID: ${existingStatus.pid})`);
          output.writeln(
            output.dim('Use "monomind mcp stop" to stop the server first, or use --force'),
          );
          return { success: false, exitCode: 1 };
        }
      }

      // Force restart or unresponsive - auto-recover
      output.printWarning(`MCP Server (PID: ${existingStatus.pid}) - restarting...`);
      try {
        // Force kill the existing process
        // #502 review: only a pid whose command line is our MCP server.
        if (existingStatus.pid && isMonomindMcpServer(existingStatus.pid)) {
          try {
            process.kill(existingStatus.pid, 'SIGKILL');
          } catch {
            // Process may already be dead
          }
        }
        const manager = getServerManager();
        await manager.stop(false, existingStatus.pid);
        output.writeln(output.dim('  Cleaned up existing server'));
      } catch {
        // Continue anyway - the stop/cleanup may partially fail
      }
    }

    // --daemon means "hand the terminal back and leave a server behind", which
    // an in-process server can never do: re-exec ourselves detached instead.
    if (daemon) {
      try {
        const { launchMcpDaemon } = await import('./mcp-daemon.js');
        const handle = await launchMcpDaemon({
          transport,
          host,
          port,
          tools,
          toolsets: parsedToolsets?.toolsets.join(','),
          readOnly,
        });

        output.writeln();
        output.printTable({
          columns: [
            { key: 'property', header: 'Property', width: 15 },
            { key: 'value', header: 'Value', width: 30 },
          ],
          data: [
            { property: 'Server PID', value: handle.pid },
            { property: 'Transport', value: transport },
            { property: 'Host', value: host },
            { property: 'Port', value: port },
            { property: 'Status', value: output.success('Running') },
          ],
        });

        output.writeln();
        output.printSuccess('MCP Server started in background');
        if (transport === 'http') {
          output.writeln(output.dim(`  Health: http://${host}:${port}/health`));
          output.writeln(output.dim(`  RPC: http://${host}:${port}/rpc`));
        } else if (transport === 'websocket') {
          output.writeln(output.dim(`  WebSocket: ws://${host}:${port}/ws`));
        }
        output.writeln(output.dim(`  Logs: ${handle.logFile}`));
        output.writeln(output.dim(`  Stop with: monomind mcp stop`));

        return { success: true, data: { running: true, pid: handle.pid, transport, host, port } };
      } catch (error) {
        output.printError(`Failed to start MCP daemon: ${(error as Error).message}`);
        return { success: false, exitCode: 1 };
      }
    }

    const options: MCPServerOptions = {
      transport,
      host,
      port,
      tools: toolList ?? 'all',
      toolsets: parsedToolsets?.toolsets ?? 'default',
      readOnly,
      daemonize: daemon,
    };

    try {
      output.writeln(output.dim('  Initializing server...'));

      const manager = getServerManager(options);

      // Setup event handlers for progress display
      manager.on('starting', () => {
        output.writeln(output.dim('  Loading tool registry...'));
      });

      manager.on('started', (data: any) => {
        output.writeln(output.dim(`  Server started in ${data.startupTime?.toFixed(2) || 0}ms`));
      });

      manager.on('log', (log: { level: string; msg: string; data?: unknown }) => {
        if (ctx.flags.verbose) {
          output.writeln(output.dim(`  [${log.level}] ${log.msg}`));
        }
      });

      // Start the server
      const status = await manager.start();

      let toolsValue: string;
      if (!toolList) {
        const registeredTools = parsedToolsets?.toolsets
          ? await listToolsForToolsets(parsedToolsets.toolsets)
          : await listMCPTools();
        const filtered = readOnly
          ? registeredTools.filter((t) => t.annotations?.readOnlyHint === true)
          : registeredTools;
        const enabledCount = filtered.filter((t) => t.enabled).length;
        toolsValue = `${enabledCount} enabled`;
      } else {
        toolsValue = `${toolList.length} enabled`;
      }

      output.writeln();
      output.printTable({
        columns: [
          { key: 'property', header: 'Property', width: 15 },
          { key: 'value', header: 'Value', width: 30 },
        ],
        data: [
          { property: 'Server PID', value: status.pid || process.pid },
          { property: 'Transport', value: transport },
          { property: 'Host', value: host },
          { property: 'Port', value: port },
          { property: 'Tools', value: toolsValue },
          { property: 'Status', value: output.success('Running') },
        ],
      });

      output.writeln();
      output.printSuccess('MCP Server started');

      if (transport === 'http') {
        output.writeln(output.dim(`  Health: http://${host}:${port}/health`));
        output.writeln(output.dim(`  RPC: http://${host}:${port}/rpc`));
      } else if (transport === 'websocket') {
        output.writeln(output.dim(`  WebSocket: ws://${host}:${port}/ws`));
      }

      return { success: true, data: status };
    } catch (error) {
      output.printError(`Failed to start MCP server: ${(error as Error).message}`);
      return { success: false, exitCode: 1 };
    }
  },
};

// Stop MCP server
export const stopCommand: Command = {
  name: 'stop',
  description: 'Stop MCP server',
  options: [
    {
      name: 'force',
      short: 'f',
      description: 'Force stop without graceful shutdown',
      type: 'boolean',
      default: false,
    },
    {
      name: 'pid',
      description: 'Stop the MCP server with this PID (see "monomind mcp status")',
      type: 'number',
    },
  ],
  examples: [
    { command: 'monomind mcp stop', description: "Stop this project's MCP server" },
    { command: 'monomind mcp stop --pid 12345', description: 'Stop one server by PID' },
  ],
  action: async (ctx: CommandContext): Promise<CommandResult> => {
    const force = ctx.flags.force as boolean;
    const pidFlag = ctx.flags.pid as number | undefined;

    // Only a server this project published a record for, or the one --pid
    // names; every MCP server of this user shares the state directory.
    const manager = getServerManager();
    const servers = await manager.listServers();
    let pid: number;
    if (pidFlag !== undefined) {
      if (!servers.some((r) => r.pid === pidFlag)) {
        output.printError(`No monomind MCP server with PID ${pidFlag} (see "monomind mcp status")`);
        return { success: false, exitCode: 1 };
      }
      pid = pidFlag;
    } else {
      const mine = servers.filter(isProjectRecord);
      if (mine.length === 0) {
        output.printInfo('MCP Server is not running');
        if (servers.length > 0) {
          output.writeln(
            output.dim(
              `  ${servers.length} server(s) run for other projects; stop one with --pid (see "monomind mcp status")`,
            ),
          );
        }
        return { success: true };
      }
      if (mine.length > 1) {
        output.printError(
          `${mine.length} MCP servers run for this project (PIDs ${mine.map((r) => r.pid).join(', ')}); choose one with --pid`,
        );
        return { success: false, exitCode: 1 };
      }
      pid = mine[0].pid;
    }
    // #502 review: never signal a pid whose command line is not our server.
    if (pid !== process.pid && !isMonomindMcpServer(pid)) {
      output.printError(`PID ${pid} is not a monomind MCP server; not stopping it`);
      return { success: false, exitCode: 1 };
    }

    if (!force && ctx.interactive) {
      const confirmed = await confirm({
        message: `Stop MCP server (PID: ${pid})?`,
        default: false,
      });

      if (!confirmed) {
        output.printInfo('Operation cancelled');
        return { success: true };
      }
    }

    output.printInfo('Stopping MCP Server...');

    try {
      if (!force) {
        output.writeln(output.dim('  Completing pending requests...'));
        output.writeln(output.dim('  Closing connections...'));
      }

      await manager.stop(force, pid);

      output.writeln(output.dim('  Releasing resources...'));
      output.printSuccess('MCP Server stopped');

      return { success: true, data: { stopped: true, force } };
    } catch (error) {
      output.printError(`Failed to stop MCP server: ${(error as Error).message}`);
      return { success: false, exitCode: 1 };
    }
  },
};

export { statusCommand } from './mcp-status-command.js';

// Restart command
export const restartCommand: Command = {
  name: 'restart',
  description: 'Restart MCP server',
  options: [
    {
      name: 'force',
      short: 'f',
      description: 'Force restart without graceful shutdown',
      type: 'boolean',
      default: false,
    },
  ],
  action: async (_ctx: CommandContext): Promise<CommandResult> => {
    output.printInfo('Restarting MCP Server...');

    try {
      const manager = getServerManager();
      const status = await manager.restart();

      output.printSuccess('MCP Server restarted');
      output.writeln(output.dim(`  PID: ${status.pid}`));

      return { success: true, data: status };
    } catch (error) {
      output.printError(`Failed to restart: ${(error as Error).message}`);
      return { success: false, exitCode: 1 };
    }
  },
};
