import { output } from '../output.js';
import type { ProjectState } from './status-project.js';
import type { getSystemStatus } from './status-system.js';

type Status = Awaited<ReturnType<typeof getSystemStatus>>;

// Display status in text format
export async function displayStatus(status: Status): Promise<void> {
  output.writeln();

  // Header: the background daemon is optional, so its absence is not reported.
  const running = status.running ? ` ${output.success('[RUNNING]')}` : '';
  output.writeln(`${output.bold('Monomind')}${running}`);
  output.writeln();

  if (status.project) displayProject(status.project, status.memory);
  else output.printWarning('Project state could not be read. Re-run with DEBUG=1 for detail.');
  output.writeln();

  // Recorded agents and tasks, only when there are any.
  if (status.agents.total) {
    output.writeln(`${output.bold('Agents')} ${status.agents.total} (monomind status agents)`);
    output.writeln();
  }
  const { tasks } = status;
  if (tasks.total) {
    output.writeln(
      `${output.bold('Tasks')} ${tasks.total}: ${tasks.pending} pending, ${tasks.running} running, ` +
        `${tasks.completed} completed, ${tasks.failed} failed`,
    );
    output.writeln();
  }

  if (status.mcp.running) {
    output.writeln(output.bold('MCP Server'));
    if (status.mcp.transport === 'stdio') {
      output.printInfo('  Running (stdio mode)');
    } else {
      output.printInfo(`  Running on port ${status.mcp.port} (${status.mcp.transport})`);
    }
    output.writeln();
  }

  // Performance section
  if (status.running) {
    output.writeln(output.bold('Performance'));
    output.printList([
      `Vector Search: ${output.success(status.performance.searchSpeed)}`,
      `CPU Usage: ${status.performance.cpuUsage.toFixed(1)}%`,
      `Memory Usage: ${status.performance.memoryUsage.toFixed(1)}%`,
    ]);
  }

  // System resources section
  output.writeln(output.bold('System Resources'));
  try {
    const { checkResources } = await import('../utils/resource-governor.js');
    const res = checkResources();
    // Bound as closures, not bare method references — output.error/.warning/.success
    // are prototype methods that read `this.colorEnabled` via `this.color()`, so
    // assigning one directly (`output.warning`) and calling it later as `memColor(...)`
    // loses that binding and throws "Cannot read properties of undefined (reading 'color')".
    const memColor =
      res.freeMemPct < 15
        ? (text: string) => output.error(text)
        : res.freeMemPct < 30
          ? (text: string) => output.warning(text)
          : (text: string) => output.success(text);
    output.printTable({
      columns: [
        { key: 'property', header: 'Property', width: 18 },
        { key: 'value', header: 'Value', width: 25, align: 'right' },
      ],
      data: [
        { property: 'Available RAM', value: memColor(`${res.freeMemMB}MB (${res.freeMemPct}%)`) },
        { property: 'SDK Processes', value: `${res.sdkProcesses} / ${res.maxSdkProcesses} max` },
        {
          property: 'Status',
          value: res.ok ? output.success('OK') : output.warning(res.reason ?? 'pressure'),
        },
      ],
    });
  } catch (err) {
    output.printInfo('  Resource governor not available');
    output.printDebug(`resource governor error: ${err instanceof Error ? err.stack : String(err)}`);
  }
}

function displayProject(project: ProjectState, memory: Status['memory']): void {
  output.writeln(output.bold('Project'));
  const line = (label: string, value: string) => output.writeln(`  ${label.padEnd(12)}${value}`);
  line('MCP config', project.mcpConfig.message);
  line('Code graph', describeGraph(project.codeGraph));
  line(
    'Memory',
    memory.backend === 'sqlite'
      ? `${memory.entries} entries (${memory.backend}, ${memory.size})`
      : 'could not be read',
  );
  const { count, names } = project.orgs;
  const more = count > 5 ? ', …' : '';
  line('Orgs', count ? `${count} (${names.slice(0, 5).join(', ')}${more})` : 'none');
  const waiting = project.pending.count;
  line(
    'Waiting',
    waiting ? `${waiting} item${waiting === 1 ? '' : 's'} — monomind org pending` : 'nothing',
  );
}

function describeGraph(graph: ProjectState['codeGraph']): string {
  if (graph.state === 'missing') return 'not built';
  if (!graph.builtAt) return 'present, freshness unknown';
  const minutes = Math.floor(Math.max(0, Date.now() - Date.parse(graph.builtAt)) / 60_000);
  const age = minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h`;
  const since = {
    current: ', at the current commit',
    behind: '; HEAD has moved since',
    unknown: '',
    missing: '',
  }[graph.state];
  return `built ${age} ago${since}`;
}

// Format health status with color
export function formatHealth(health: string): string {
  switch (health) {
    case 'healthy':
      return output.success(health);
    case 'degraded':
      return output.warning(health);
    case 'unhealthy':
    case 'stopped':
      return output.error(health);
    default:
      return health;
  }
}
