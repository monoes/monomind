/**
 * Agent operational commands — metrics, pool, health
 */

import { callMCPTool, MCPClientError } from '../mcp-client.js';
import { output } from '../output.js';
import type { Command, CommandContext, CommandResult } from '../types.js';
import { formatStatus } from './agent-lifecycle.js';

// ─── metrics subcommand ──────────────────────────────────────────────────────

export const metricsCommand: Command = {
  name: 'metrics',
  description: 'Show agent performance metrics',
  action: async (ctx: CommandContext): Promise<CommandResult> => {
    // Previously read from .swarm/agents/*.json (one file per agent) — a
    // directory nothing in the codebase has ever written to. agent_spawn
    // (agent-tools.ts) persists to a single store.json at
    // getMonomindDataRoot()/agents/store.json, keyed by agentId. This
    // command was structurally incapable of reflecting a single real
    // spawned agent; always reported zero regardless of activity. Read the
    // real store instead.
    const { loadAgentStore } = await import('../mcp-tools/agent-tools.js');
    const store = loadAgentStore();
    const agents = Object.values(store.agents);

    let totalAgents = 0;
    let activeAgents = 0;
    let tasksCompleted = 0;
    const typeCounts: Record<string, { count: number; tasks: number }> = {};

    for (const agent of agents) {
      totalAgents++;
      const agType = agent.agentType || 'unknown';
      if (!typeCounts[agType]) typeCounts[agType] = { count: 0, tasks: 0 };
      typeCounts[agType].count++;
      if (agent.status !== 'terminated') activeAgents++;
      // AgentRecord tracks a single taskCount, not a completed/failed
      // breakdown — this is the best available proxy for "task activity",
      // not literally "completed" tasks. Success-rate data doesn't exist
      // anywhere in the current agent store schema, so it's reported as
      // N/A below rather than fabricated.
      const taskCount = agent.taskCount || 0;
      typeCounts[agType].tasks += taskCount;
      tasksCompleted += taskCount;
    }

    let vectorCount = 0;
    try {
      const { bridgeGetBackendStats } = await import('../memory/memory-bridge.js');
      const backendStats = await bridgeGetBackendStats();
      vectorCount = backendStats?.totalEntries ?? 0;
    } catch {
      /* backend unavailable */
    }

    const byType = Object.entries(typeCounts).map(([type, data]) => ({
      type,
      count: data.count,
      tasks: data.tasks,
      successRate: 'N/A', // not tracked in the current agent store schema
    }));

    const avgSuccessRate = 'N/A'; // not tracked in the current agent store schema

    const metrics = {
      summary: {
        totalAgents,
        activeAgents,
        tasksCompleted,
        avgSuccessRate,
        vectorCount,
        note: totalAgents === 0 ? 'No agents spawned yet. Use: agent spawn -t coder' : undefined,
      },
      byType,
      performance: {
        memoryEntries: `${vectorCount} entries`,
        searchBackend: vectorCount > 0 ? 'SQLite' : 'none',
      },
    };

    if (ctx.flags.format === 'json') {
      output.printJson(metrics);
      return { success: true, data: metrics };
    }

    output.writeln();
    output.writeln(output.bold('Agent Metrics'));
    output.writeln();

    output.printTable({
      columns: [
        { key: 'metric', header: 'Metric', width: 20 },
        { key: 'value', header: 'Value', width: 15, align: 'right' },
      ],
      data: [
        { metric: 'Total Agents', value: metrics.summary.totalAgents },
        { metric: 'Active Agents', value: metrics.summary.activeAgents },
        { metric: 'Task Count', value: metrics.summary.tasksCompleted },
        { metric: 'Success Rate', value: metrics.summary.avgSuccessRate },
        { metric: 'Memory Entries', value: metrics.summary.vectorCount },
      ],
    });

    output.writeln();
    output.writeln(output.bold('By Agent Type'));
    output.printTable({
      columns: [
        { key: 'type', header: 'Type', width: 12 },
        { key: 'count', header: 'Count', width: 8, align: 'right' },
        { key: 'tasks', header: 'Tasks', width: 8, align: 'right' },
        { key: 'successRate', header: 'Success', width: 10, align: 'right' },
      ],
      data: metrics.byType,
    });

    if (metrics.summary.note) {
      output.writeln();
      output.writeln(output.dim(metrics.summary.note));
    }

    output.writeln();
    output.writeln(output.bold('Memory'));
    output.printList([
      `Entries: ${output.success(metrics.performance.memoryEntries)}`,
      `Backend: ${output.success(metrics.performance.searchBackend)}`,
    ]);

    return { success: true, data: metrics };
  },
};

// ─── pool subcommand ─────────────────────────────────────────────────────────

export const poolCommand: Command = {
  name: 'pool',
  description: 'Show agent pool status, or scale it to a target size',
  options: [
    {
      name: 'size',
      short: 's',
      description: 'Scale the pool to this many agents (omit to just show status)',
      type: 'number',
    },
  ],
  examples: [
    { command: 'monomind agent pool', description: 'Show current pool status' },
    { command: 'monomind agent pool --size 5', description: 'Scale the pool to 5 agents' },
  ],
  action: async (ctx: CommandContext): Promise<CommandResult> => {
    try {
      const size = ctx.flags.size as number | undefined;

      if (size !== undefined) {
        const result = await callMCPTool<{
          agentType: string;
          previousSize: number;
          targetSize: number;
          newSize: number;
          added: string[];
          removed: string[];
          note?: string;
        }>('agent_pool', { action: 'scale', targetSize: size });

        if (ctx.flags.format === 'json') {
          output.printJson(result);
          return { success: true, data: result };
        }

        output.writeln();
        output.printBox(
          [
            `Agent Type: ${result.agentType}`,
            `Previous Size: ${result.previousSize}`,
            `Target Size: ${result.targetSize}`,
            `New Size: ${result.newSize}`,
            ...(result.added.length > 0 ? [`Added: ${result.added.join(', ')}`] : []),
            ...(result.removed.length > 0 ? [`Removed: ${result.removed.join(', ')}`] : []),
          ].join('\n'),
          'Agent Pool Scale',
        );
        if (result.note) output.printInfo(result.note);

        return { success: true, data: result };
      }

      const result = await callMCPTool<{
        poolId: string;
        currentSize: number;
        utilization: number;
        agents: Array<{ id: string; type: string; status: string }>;
      }>('agent_pool', {});

      if (ctx.flags.format === 'json') {
        output.printJson(result);
        return { success: true, data: result };
      }

      output.writeln();
      const utilization = result.utilization ?? 0;
      output.printBox(
        [
          `Pool ID: ${result.poolId ?? 'default'}`,
          `Current Size: ${result.currentSize ?? 0}`,
          `Utilization: ${(utilization * 100).toFixed(1)}%`,
        ].join('\n'),
        'Agent Pool',
      );

      const agents = result.agents ?? [];
      if (agents.length > 0) {
        output.writeln();
        output.writeln(output.bold('Pool Agents'));
        output.printTable({
          columns: [
            { key: 'id', header: 'ID', width: 20 },
            { key: 'type', header: 'Type', width: 15 },
            { key: 'status', header: 'Status', width: 12, format: formatStatus },
          ],
          data: agents,
        });
      }

      return { success: true, data: result };
    } catch (error) {
      output.printError(
        error instanceof MCPClientError
          ? `Pool error: ${error.message}`
          : `Unexpected error: ${String(error)}`,
      );
      return { success: false, exitCode: 1 };
    }
  },
};

// ─── health subcommand ───────────────────────────────────────────────────────

function formatHealthStatus(health: unknown): string {
  switch (String(health)) {
    case 'healthy':
      return output.success(String(health));
    case 'degraded':
      return output.warning(String(health));
    case 'unhealthy':
      return output.error(String(health));
    default:
      return String(health);
  }
}

export const healthCommand: Command = {
  name: 'health',
  description: 'Show agent health and metrics',
  options: [
    { name: 'id', short: 'i', description: 'Agent ID (all if not specified)', type: 'string' },
    {
      name: 'detailed',
      short: 'd',
      description: 'Show detailed health metrics',
      type: 'boolean',
      default: false,
    },
    {
      name: 'watch',
      short: 'w',
      description: 'Watch mode (refresh every 5s)',
      type: 'boolean',
      default: false,
    },
  ],
  examples: [
    { command: 'monomind agent health', description: 'Show all agents health' },
    {
      command: 'monomind agent health -i agent-001 -d',
      description: 'Detailed health for specific agent',
    },
  ],
  action: async (ctx: CommandContext): Promise<CommandResult> => {
    // --watch was declared (and documented as "refresh every 5s") but never
    // read, so the command rendered once and exited. Mirrors the watch loop in
    // commands/status.ts.
    if (ctx.flags.watch as boolean) {
      return watchAgentHealth(ctx);
    }
    return renderAgentHealth(ctx);
  },
};

const WATCH_INTERVAL_MS = 5000;

async function watchAgentHealth(ctx: CommandContext): Promise<CommandResult> {
  const refresh = async () => {
    process.stdout.write('\x1b[2J\x1b[H');
    output.writeln(
      output.dim(
        `Last updated: ${new Date().toLocaleTimeString()} — refreshing every 5s. Press Ctrl+C to exit.`,
      ),
    );
    await renderAgentHealth(ctx);
  };

  await refresh();
  const intervalId = setInterval(() => {
    void refresh();
  }, WATCH_INTERVAL_MS);

  // `once` so repeated invocations don't accumulate SIGINT handlers.
  return new Promise<CommandResult>((resolve) => {
    process.once('SIGINT', () => {
      clearInterval(intervalId);
      output.writeln();
      output.printInfo('Watch mode stopped');
      resolve({ success: true });
    });
  });
}

async function renderAgentHealth(ctx: CommandContext): Promise<CommandResult> {
  {
    const agentId = ctx.args[0] || (ctx.flags.id as string);
    const detailed = ctx.flags.detailed as boolean;

    try {
      const result = await callMCPTool<{
        agents: Array<{
          id: string;
          type: string;
          health: 'healthy' | 'degraded' | 'unhealthy';
          uptime: number;
          memory: { used: number; limit: number };
          cpu: number;
          tasks: { active: number; queued: number; completed: number; failed: number };
          latency: { avg: number; p99: number };
          errors: { count: number; lastError?: string };
        }>;
        // Real tool fields are `cpu`/`memory` (both `null` today — per-agent
        // OS metrics aren't tracked; see agent_health's `_note`), not
        // `avgCpu`/`avgMemory`.
        overall: {
          healthy: number;
          degraded: number;
          unhealthy: number;
          cpu: number | null;
          memory: number | null;
        };
      }>('agent_health', { agentId, detailed });

      if (ctx.flags.format === 'json') {
        output.printJson(result);
        return { success: true, data: result };
      }

      output.writeln();
      output.writeln(output.bold('Agent Health'));
      output.writeln();

      const overall = result.overall ?? {
        healthy: 0,
        degraded: 0,
        unhealthy: 0,
        cpu: null,
        memory: null,
      };
      const overallParts = [
        `Healthy: ${output.success(String(overall.healthy ?? 0))}`,
        `Degraded: ${output.warning(String(overall.degraded ?? 0))}`,
        `Unhealthy: ${output.error(String(overall.unhealthy ?? 0))}`,
      ];
      // CPU/memory aren't tracked per agent yet — omit rather than show a
      // fake 0.0%.
      if (overall.cpu != null) overallParts.push(`Avg CPU: ${overall.cpu.toFixed(1)}%`);
      if (overall.memory != null)
        overallParts.push(`Avg Memory: ${(overall.memory * 100).toFixed(1)}%`);
      output.printBox(overallParts.join('  |  '), 'Overall Status');

      const healthAgents = result.agents ?? [];
      output.writeln();
      output.printTable({
        columns: [
          { key: 'id', header: 'Agent ID', width: 18 },
          { key: 'type', header: 'Type', width: 12 },
          { key: 'health', header: 'Health', width: 10, format: formatHealthStatus },
          // CPU/Memory columns removed — agent_health doesn't return
          // per-agent OS metrics (see its `_note` field); showing them
          // rendered a fake 0.0% for every agent.
          {
            key: 'tasks',
            header: 'Tasks',
            width: 12,
            align: 'right',
            format: (v: unknown) => {
              const t = v as { active: number; completed: number } | undefined;
              return t ? `${t.active ?? 0}/${t.completed ?? 0}` : '0/0';
            },
          },
        ],
        data: healthAgents,
      });

      if (detailed && healthAgents.length > 0) {
        output.writeln();
        output.writeln(output.bold('Detailed Metrics'));
        for (const agent of healthAgents) {
          output.writeln();
          output.writeln(output.highlight(agent.id));
          const uptime = agent.uptime ?? 0;
          const latency = agent.latency ?? { avg: 0, p99: 0 };
          const tasks = agent.tasks ?? { completed: 0, failed: 0, queued: 0 };
          const errors = agent.errors ?? { count: 0 };
          output.printList([
            `Uptime: ${(uptime / 1000 / 60).toFixed(1)} min`,
            `Latency: avg ${(latency.avg ?? 0).toFixed(1)}ms, p99 ${(latency.p99 ?? 0).toFixed(1)}ms`,
            `Tasks: ${tasks.completed ?? 0} completed, ${tasks.failed ?? 0} failed, ${tasks.queued ?? 0} queued`,
            `Errors: ${errors.count ?? 0}${errors.lastError ? ` (${errors.lastError})` : ''}`,
          ]);
        }
      }

      return { success: true, data: result };
    } catch (error) {
      output.printError(
        error instanceof MCPClientError
          ? `Health check error: ${error.message}`
          : `Unexpected error: ${String(error)}`,
      );
      return { success: false, exitCode: 1 };
    }
  }
}
