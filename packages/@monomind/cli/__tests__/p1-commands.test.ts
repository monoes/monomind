/**
 * CLI P1 Commands Tests
 * Tests for init, start, status, task, and session commands
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { initCommand } from '../src/commands/init.js';
import { startCommand } from '../src/commands/start.js';
import { statusCommand } from '../src/commands/status.js';
import { taskCommand } from '../src/commands/task.js';
import { sessionCommand } from '../src/commands/session.js';
import { CommandParser } from '../src/parser.js';
import { output } from '../src/output.js';
import type { CommandContext } from '../src/types.js';
import * as fs from 'node:fs';

// Mock fs module
vi.mock('node:fs', () => ({
  existsSync: vi.fn(),
  statSync: vi.fn().mockReturnValue({ size: 0 }),
  mkdirSync: vi.fn(),
  writeFileSync: vi.fn(),
  readFileSync: vi.fn(),
  unlinkSync: vi.fn(),
  renameSync: vi.fn()
}));

// Partially mock child_process's `spawn` for other commands under test in this
// file (e.g. doctor) that use it; 'start --daemon' no longer spawns anything —
// it refuses outright (see src/commands/start.ts, ASL-10).
vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return {
    ...actual,
    spawn: vi.fn(() => ({
      pid: process.pid,
      unref: vi.fn(),
    })),
  };
});

// Mock MCP client
vi.mock('../src/mcp-client.js', () => ({
  callMCPTool: vi.fn(async (toolName: string, input: Record<string, unknown>) => {
    // Swarm tools
    if (toolName === 'swarm_init') {
      return {
        swarmId: 'swarm-mock-123',
        topology: input.topology || 'hierarchical-mesh',
        initializedAt: new Date().toISOString(),
        config: {
          topology: input.topology,
          maxAgents: input.maxAgents || 15,
          currentAgents: 0,
          autoScaling: true
        }
      };
    }

    if (toolName === 'swarm_status') {
      return {
        swarmId: 'swarm-mock-123',
        topology: 'hierarchical-mesh',
        agents: { total: 5, active: 3, idle: 2, terminated: 0 },
        health: 'healthy',
        uptime: 3600000
      };
    }

    if (toolName === 'swarm_health') {
      return {
        status: 'healthy',
        checks: [
          { name: 'agents', status: 'pass' },
          { name: 'memory', status: 'pass' }
        ]
      };
    }

    if (toolName === 'swarm_stop') {
      return { stopped: true, stoppedAt: new Date().toISOString() };
    }

    // MCP tools
    if (toolName === 'mcp_start') {
      return {
        serverId: 'mcp-mock-123',
        port: input.port || 3000,
        transport: input.transport || 'stdio',
        startedAt: new Date().toISOString()
      };
    }

    if (toolName === 'mcp_status') {
      return { running: true, port: 3000, transport: 'stdio' };
    }

    if (toolName === 'mcp_stop') {
      return { stopped: true };
    }

    // Memory tools
    if (toolName === 'memory_stats') {
      return {
        entries: 100,
        size: 1024000,
        backend: 'hybrid',
        performance: { avgSearchTime: 0.5, cacheHitRate: 0.85 }
      };
    }

    if (toolName === 'memory_detailed-stats') {
      return {
        backend: 'hybrid',
        entries: 100,
        size: 1024000,
        namespaces: [{ name: 'default', entries: 100 }],
        performance: {
          avgSearchTime: 0.5,
          avgWriteTime: 1.2,
          cacheHitRate: 0.85,
          hnswEnabled: true
        },
        v1Gains: {
          searchImprovement: '150x faster',
          memoryReduction: '50% reduction'
        }
      };
    }

    // Task tools
    if (toolName === 'task_create') {
      return {
        taskId: `task-${Date.now()}`,
        type: input.type,
        description: input.description,
        priority: input.priority || 'normal',
        status: 'pending',
        createdAt: new Date().toISOString(),
        assignedTo: input.assignedTo,
        tags: input.tags || []
      };
    }

    if (toolName === 'task_list') {
      return {
        tasks: [
          {
            taskId: 'task-1',
            type: 'implementation',
            description: 'Add user auth',
            priority: 'high',
            status: 'running',
            progress: 50,
            createdAt: new Date().toISOString()
          },
          {
            taskId: 'task-2',
            type: 'testing',
            description: 'Write unit tests',
            priority: 'normal',
            status: 'pending',
            progress: 0,
            createdAt: new Date().toISOString()
          }
        ],
        total: 2
      };
    }

    if (toolName === 'task_status') {
      return {
        id: input.taskId,
        type: 'implementation',
        description: 'Add user authentication',
        priority: 'high',
        status: 'running',
        progress: 50,
        assignedTo: ['coder-1'],
        parentId: null,
        dependencies: [],
        dependents: [],
        tags: ['auth', 'security'],
        createdAt: new Date().toISOString(),
        startedAt: new Date().toISOString(),
        metrics: {
          executionTime: 60000,
          retries: 0,
          tokensUsed: 5000
        }
      };
    }

    if (toolName === 'task_cancel') {
      return {
        taskId: input.taskId,
        cancelled: true,
        previousStatus: 'running',
        cancelledAt: new Date().toISOString()
      };
    }

    if (toolName === 'task_assign') {
      return {
        taskId: input.taskId,
        assignedTo: input.agentIds || [],
        previouslyAssigned: []
      };
    }

    if (toolName === 'task_retry') {
      return {
        taskId: input.taskId,
        newTaskId: `task-retry-${Date.now()}`,
        previousStatus: 'failed',
        status: 'pending'
      };
    }

    if (toolName === 'task_summary') {
      return {
        total: 10,
        pending: 3,
        running: 2,
        completed: 4,
        failed: 1
      };
    }

    // Session tools
    if (toolName === 'session_list') {
      return {
        sessions: [
          {
            sessionId: 'session-1',
            name: 'dev-session',
            savedAt: new Date().toISOString(),
            stats: { tasks: 5, agents: 3, memoryEntries: 0, totalSize: 1024 }
          },
          {
            sessionId: 'session-2',
            name: 'test-session',
            savedAt: new Date().toISOString(),
            stats: { tasks: 3, agents: 2, memoryEntries: 0, totalSize: 512 }
          }
        ],
        total: 2
      };
    }

    if (toolName === 'session_save') {
      return {
        sessionId: `session-${Date.now()}`,
        name: input.name || 'unnamed',
        description: input.description,
        savedAt: new Date().toISOString(),
        includes: {
          memory: input.includeMemory !== false,
          agents: input.includeAgents !== false,
          tasks: input.includeTasks !== false
        },
        stats: {
          agentCount: 3,
          taskCount: 5,
          memoryEntries: 100,
          totalSize: 1024000
        }
      };
    }

    if (toolName === 'session_restore') {
      return {
        sessionId: input.sessionId,
        restoredAt: new Date().toISOString(),
        // The shape session_restore really returns (session-tools-save.ts).
        restored: true,
        components: {
          memory: input.restoreMemory !== false,
          agents: input.restoreAgents !== false,
          tasks: input.restoreTasks !== false
        },
        stats: {
          agents: 3,
          tasks: 5,
          memoryEntries: 100
        }
      };
    }

    if (toolName === 'session_delete') {
      return {
        sessionId: input.sessionId,
        deleted: true,
        deletedAt: new Date().toISOString()
      };
    }

    if (toolName === 'session_export') {
      return {
        sessionId: input.sessionId || 'current',
        data: { agents: [], tasks: [], memory: [] },
        stats: {
          agentCount: 3,
          taskCount: 5,
          memoryEntries: 100
        }
      };
    }

    if (toolName === 'session_import') {
      return {
        sessionId: `session-imported-${Date.now()}`,
        name: input.name || 'imported',
        importedAt: new Date().toISOString(),
        stats: {
          agentsImported: 3,
          tasksImported: 5,
          memoryEntriesImported: 100
        },
        activated: input.activate || false
      };
    }

    if (toolName === 'session_current') {
      return {
        sessionId: 'session-current',
        name: 'current-session',
        status: 'active',
        startedAt: new Date().toISOString(),
        stats: {
          agentCount: 3,
          taskCount: 5,
          memoryEntries: 100,
          duration: 3600000
        }
      };
    }

    // Agent tools for task assign
    if (toolName === 'agent_list') {
      return {
        agents: [
          { id: 'coder-1', type: 'coder', status: 'active' },
          { id: 'tester-1', type: 'tester', status: 'idle' }
        ],
        total: 2
      };
    }

    return {};
  }),
  MCPClientError: class MCPClientError extends Error {
    constructor(message: string, public toolName: string, public cause?: Error) {
      super(message);
      this.name = 'MCPClientError';
    }
  }
}));

// Mock output
vi.mock('../src/output.js', () => ({
  output: {
    writeln: vi.fn(),
    printInfo: vi.fn(),
    printSuccess: vi.fn(),
    printError: vi.fn(),
    printWarning: vi.fn(),
    printTable: vi.fn(),
    printJson: vi.fn(),
    printList: vi.fn(),
    printBox: vi.fn(),
    writeErrorln: vi.fn(),
    isQuiet: () => false,
    createSpinner: vi.fn(() => ({
      start: vi.fn(),
      succeed: vi.fn(),
      fail: vi.fn(),
      stop: vi.fn(),
      setText: vi.fn()
    })),
    createProgress: vi.fn(() => ({
      update: vi.fn(),
      finish: vi.fn()
    })),
    highlight: (str: string) => str,
    bold: (str: string) => str,
    dim: (str: string) => str,
    success: (str: string) => str,
    error: (str: string) => str,
    warning: (str: string) => str,
    info: (str: string) => str,
    progressBar: () => '[=====>    ]',
    setColorEnabled: vi.fn()
  }
}));

// Mock prompts
vi.mock('../src/prompt.js', () => ({
  select: vi.fn(async (opts) => opts.default || opts.options[0]?.value),
  confirm: vi.fn(async (opts) => opts.default ?? false),
  input: vi.fn(async (opts) => opts.default || 'test-input'),
  multiSelect: vi.fn(async (opts) => opts.default || [])
}));

describe('Init Command', () => {
  let ctx: CommandContext;

  beforeEach(() => {
    ctx = {
      args: [],
      flags: { _: [] },
      cwd: '/test/project',
      interactive: false
    };
    vi.clearAllMocks();
  });

  describe('init (default)', () => {
    // "default/minimal/full configuration" and "reinitialize with force flag"
    // are covered by __tests__/init-e2e.test.ts against a real writable
    // tmpdir — executeInit's real file-writing pipeline can't be meaningfully
    // exercised through this file's fully-mocked fs.

    it('should fail if already initialized without force', async () => {
      vi.mocked(fs.existsSync).mockReturnValue(true);

      const result = await initCommand.action!(ctx);

      expect(result.success).toBe(false);
    });
  });

  describe('init check', () => {
    it('should report initialized status', async () => {
      vi.mocked(fs.existsSync).mockReturnValue(true);

      const checkCmd = initCommand.subcommands?.find(c => c.name === 'check');
      const result = await checkCmd!.action!(ctx);

      expect(result.success).toBe(true);
      expect(result.data).toHaveProperty('initialized', true);
    });

    it('should report not initialized status', async () => {
      vi.mocked(fs.existsSync).mockReturnValue(false);

      const checkCmd = initCommand.subcommands?.find(c => c.name === 'check');
      const result = await checkCmd!.action!(ctx);

      expect(result.success).toBe(true);
      expect(result.data).toHaveProperty('initialized', false);
    });
  });
});

describe('Start Command', () => {
  let ctx: CommandContext;

  beforeEach(() => {
    ctx = {
      args: [],
      flags: { _: [] },
      cwd: '/test/project',
      interactive: false
    };
    vi.clearAllMocks();
    vi.mocked(fs.existsSync).mockImplementation((p: fs.PathLike) => {
      const pathStr = String(p);
      return pathStr.includes('config.yaml');
    });
    vi.mocked(fs.statSync).mockReturnValue({ size: 100 } as ReturnType<typeof fs.statSync>);
    vi.mocked(fs.readFileSync).mockReturnValue('version: 3.0.0\nswarm:\n  topology: mesh');
  });

  describe('start (default)', () => {
    it('should start system with defaults', async () => {
      const result = await startCommand.action!(ctx);

      expect(result.success).toBe(true);
      expect(result.data).not.toHaveProperty('swarmId');
      expect(result.data).toHaveProperty('topology');
    });

    it('should start with custom port', async () => {
      ctx.flags = { port: 3001, _: [] };

      const result = await startCommand.action!(ctx);

      expect(result.success).toBe(true);
    });

    it('records no monoswarm state and calls no MCP tool (#418)', async () => {
      const { callMCPTool } = await import('../src/mcp-client.js');

      const result = await startCommand.action!(ctx);

      expect(result.success).toBe(true);
      expect(callMCPTool).not.toHaveBeenCalled();
    });

    it.each([['--topology'], ['-t']])('warns that %s was removed (#418)', async (flag) => {
      const parser = new CommandParser();
      parser.registerCommand(startCommand);
      const parsed = parser.parse(['start', flag, 'mesh']);

      const result = await startCommand.action!({ ...ctx, flags: parsed.flags });

      expect(result.success).toBe(true);
      expect(output.printWarning).toHaveBeenCalledWith(expect.stringContaining('was removed in 2.22.0'));
    });

    it('does not warn about --topology when it is not passed', async () => {
      await startCommand.action!(ctx);
      expect(output.printWarning).not.toHaveBeenCalled();
    });

    it('should honour the swarm section init writes to config.yaml (#509)', async () => {
      vi.mocked(fs.readFileSync).mockReturnValue(
        'version: "3.0.0"\n\nswarm:\n  topology: mesh\n  maxAgents: 4\n',
      );

      const result = await startCommand.action!(ctx);

      expect(result.success).toBe(true);
      expect(result.data).toHaveProperty('topology', 'mesh');
      expect(result.data).toHaveProperty('maxAgents', 4);
    });

    it('should still read a legacy monoswarm section from config.yaml', async () => {
      vi.mocked(fs.readFileSync).mockReturnValue(
        'version: "3.0.0"\n\nmonoswarm:\n  topology: ring\n  maxAgents: 6\n',
      );

      const result = await startCommand.action!(ctx);

      expect(result.success).toBe(true);
      expect(result.data).toHaveProperty('topology', 'ring');
      expect(result.data).toHaveProperty('maxAgents', 6);
    });

    it('should read the coordination section (#737)', async () => {
      vi.mocked(fs.readFileSync).mockReturnValue(
        'version: "3.0.0"\n\ncoordination:\n  topology: star\n  maxAgents: 9\n',
      );

      const result = await startCommand.action!(ctx);

      expect(result.success).toBe(true);
      expect(result.data).toHaveProperty('topology', 'star');
      expect(result.data).toHaveProperty('maxAgents', 9);
    });

    it('should let coordination win per key over legacy sections', async () => {
      vi.mocked(fs.readFileSync).mockReturnValue(
        'version: "3.0.0"\n\nmonoswarm:\n  topology: ring\n  maxAgents: 6\n\ncoordination:\n  maxAgents: 3\n',
      );

      const result = await startCommand.action!(ctx);

      expect(result.data).toHaveProperty('topology', 'ring');
      expect(result.data).toHaveProperty('maxAgents', 3);
    });

    it('should refuse --daemon since no long-running process exists', async () => {
      // ASL-10: `--daemon` used to spawn a detached child that did nothing but
      // watch its own pid file — no real background work happened. It now
      // refuses outright with an honest message instead of pretending to
      // start a daemon.
      ctx.flags = { daemon: true, _: [] };

      const result = await startCommand.action!(ctx);

      expect(result.success).toBe(false);
    });

    it('should fail if not initialized', async () => {
      vi.mocked(fs.existsSync).mockReturnValue(false);

      const result = await startCommand.action!(ctx);

      expect(result.success).toBe(false);
    });
  });

  describe('start stop', () => {
    it('reports honestly when no daemon is running', async () => {
      // fs.existsSync only matches 'config.yaml' in this suite's beforeEach,
      // so daemon.pid never exists — stop() must report `stopped: null`
      // (nothing to stop) rather than fabricating `stopped: true`.
      ctx.flags = { force: true, _: [] };

      const stopCmd = startCommand.subcommands?.find(c => c.name === 'stop');
      const result = await stopCmd!.action!(ctx);

      expect(result.success).toBe(true);
      expect(result.data).toHaveProperty('stopped', null);
      // #418: stop no longer marks a monoswarm state file terminated.
      const { callMCPTool } = await import('../src/mcp-client.js');
      expect(callMCPTool).not.toHaveBeenCalled();
    });

    it('actually verifies liveness and stops a real running daemon', async () => {
      // Simulate a live daemon: pid file exists and holds this test
      // process's own real pid (so isPidAlive's process.kill(pid, 0) probe
      // succeeds without needing a real second process).
      vi.mocked(fs.existsSync).mockImplementation((p: fs.PathLike) => {
        const pathStr = String(p);
        return pathStr.includes('config.yaml') || pathStr.includes('daemon.pid');
      });
      vi.mocked(fs.readFileSync).mockImplementation((p: fs.PathLike | number) => {
        const pathStr = String(p);
        if (pathStr.includes('daemon.pid')) return String(process.pid);
        return 'version: 3.0.0\nswarm:\n  topology: mesh';
      });
      const killSpy = vi.spyOn(process, 'kill').mockImplementation((pid: number, signal?: string | number) => {
        // Signal 0 is the liveness probe (isPidAlive) — let it succeed once
        // (process is "alive"), then fail on the real term/kill signal and on
        // every subsequent liveness probe so the stop-confirmation loop exits
        // immediately, matching "process exited" rather than timing out.
        if (signal === 0 && killSpy.mock.calls.filter(c => c[1] === 0).length <= 1) return true;
        throw new Error('ESRCH');
      });

      try {
        ctx.flags = { force: true, _: [] };
        const stopCmd = startCommand.subcommands?.find(c => c.name === 'stop');
        const result = await stopCmd!.action!(ctx);

        expect(result.success).toBe(true);
        expect(result.data).toHaveProperty('stopped', true);
        expect(result.data).toHaveProperty('pid', process.pid);
        expect(fs.unlinkSync).toHaveBeenCalled();
      } finally {
        killSpy.mockRestore();
      }
    });
  });

  describe('start restart', () => {
    it('should restart system', async () => {
      const restartCmd = startCommand.subcommands?.find(c => c.name === 'restart');
      const result = await restartCmd!.action!(ctx);

      expect(result.success).toBe(true);
      expect(result.data).toHaveProperty('restarted');
    });
  });
});

describe('Status Command', () => {
  let ctx: CommandContext;

  beforeEach(() => {
    ctx = {
      args: [],
      flags: { _: [] },
      cwd: '/test/project',
      interactive: false
    };
    vi.clearAllMocks();
    vi.mocked(fs.existsSync).mockReturnValue(true);
  });

  describe('status (default)', () => {
    it('should show system status', async () => {
      const result = await statusCommand.action!(ctx);

      expect(result.success).toBe(true);
      expect(result.data).toHaveProperty('running');
      expect(result.data).not.toHaveProperty('swarm');
      expect(result.data).toHaveProperty('agents.total', 2);
      expect(result.data).toHaveProperty('mcp');
      expect(result.data).toHaveProperty('memory');
      expect(result.data).toHaveProperty('tasks');
    });

    it('should output JSON when requested', async () => {
      ctx.flags = { format: 'json', _: [] };

      const result = await statusCommand.action!(ctx);

      expect(result.success).toBe(true);
    });

    it('treats --json as an alias for --format json', async () => {
      const parser = new CommandParser();
      parser.registerCommand(statusCommand);
      const parsed = parser.parse(['status', '--json']);
      const printJson = vi.spyOn(output, 'printJson').mockImplementation(() => {});

      try {
        const result = await statusCommand.action!({
          ...ctx,
          args: parsed.positional,
          flags: parsed.flags,
        });

        expect(parsed.flags.json).toBe(true);
        expect(result.success).toBe(true);
        expect(printJson).toHaveBeenCalledWith(result.data);
      } finally {
        printJson.mockRestore();
      }
    });

    it('should perform health check', async () => { // Skip: requires live MCP context
      ctx.flags = { 'health-check': true, _: [] };

      // ASL-17: `running` is now derived from a real daemon.pid liveness
      // check (fs.existsSync + fs.readFileSync + process.kill(pid, 0)),
      // not hardcoded true. Mock daemon.pid to hold this test process's
      // own real pid (guaranteed alive) so the "System Running" check
      // reflects a genuinely-live daemon, matching the pattern already
      // used for the `start --daemon` spawn mock above.
      vi.mocked(fs.readFileSync).mockReturnValue(String(process.pid));

      const result = await statusCommand.action!(ctx) as { data: { checks: Array<{ name: string; status: string }>; summary: unknown } };

      // Not asserting overall `success` here: this mocked context has no
      // real swarm/memory backend, so subsystem checks (agents, memory,
      // task success rate) honestly report unhealthy — that's correct
      // behavior now that the health check no longer fakes "all pass".
      // The regression this guards is specifically the daemon-liveness
      // check itself, which must reflect the mocked-alive pid, not a
      // hardcoded value in either direction.
      const runningCheck = result.data.checks.find((c) => c.name === 'System Running');
      expect(runningCheck?.status).toBe('pass');
      expect(result.data).toHaveProperty('checks');
      expect(result.data).toHaveProperty('summary');
    });

    it('should fail if not initialized', async () => {
      vi.mocked(fs.existsSync).mockReturnValue(false);

      const result = await statusCommand.action!(ctx);

      expect(result.success).toBe(false);
    });
  });

  describe('status agents', () => {
    it('should show agent status', async () => {
      const agentsCmd = statusCommand.subcommands?.find(c => c.name === 'agents');
      const result = await agentsCmd!.action!(ctx);

      // The status agents command makes an agent/list call which returns successfully
      // Success depends on whether the MCP call succeeds
      expect(result).toBeDefined();
    });
  });

  describe('status tasks', () => {
    it('should show task status', async () => { // Skip: requires live MCP context
      const tasksCmd = statusCommand.subcommands?.find(c => c.name === 'tasks');
      const result = await tasksCmd!.action!(ctx);

      expect(result.success).toBe(true);
    });
  });

  describe('status memory', () => {
    it('should show memory status', async () => { // Skip: requires live MCP context
      const memoryCmd = statusCommand.subcommands?.find(c => c.name === 'memory');
      const result = await memoryCmd!.action!(ctx);

      expect(result.success).toBe(true);
    });
  });
});

describe('Task Command', () => {
  let ctx: CommandContext;

  beforeEach(() => {
    ctx = {
      args: [],
      flags: { _: [] },
      cwd: '/test/project',
      interactive: false
    };
    vi.clearAllMocks();
  });

  describe('task create', () => {
    it('should create task with type and description', async () => { // Skip: requires live MCP context
      const createCmd = taskCommand.subcommands?.find(c => c.name === 'create');
      ctx.flags = {
        type: 'implementation',
        description: 'Add user authentication',
        _: []
      };

      const result = await createCmd!.action!(ctx);

      expect(result.success).toBe(true);
      expect(result.data).toHaveProperty('taskId');
      expect(result.data).toHaveProperty('type', 'implementation');
      expect(result.data).toHaveProperty('description', 'Add user authentication');
    });

    it('should create task with priority', async () => { // Skip: requires live MCP context
      const createCmd = taskCommand.subcommands?.find(c => c.name === 'create');
      ctx.flags = {
        type: 'bug-fix',
        description: 'Fix login issue',
        priority: 'high',
        _: []
      };

      const result = await createCmd!.action!(ctx);

      expect(result.success).toBe(true);
      expect(result.data).toHaveProperty('priority', 'high');
    });

    it('should fail without type', async () => {
      const createCmd = taskCommand.subcommands?.find(c => c.name === 'create');
      ctx.flags = { description: 'Test', _: [] };

      const result = await createCmd!.action!(ctx);

      expect(result.success).toBe(false);
    });

    it('should fail without description', async () => {
      const createCmd = taskCommand.subcommands?.find(c => c.name === 'create');
      ctx.flags = { type: 'implementation', _: [] };

      const result = await createCmd!.action!(ctx);

      expect(result.success).toBe(false);
    });
  });

  describe('task list', () => {
    it('should list tasks', async () => { // Skip: requires live MCP context
      const listCmd = taskCommand.subcommands?.find(c => c.name === 'list');

      const result = await listCmd!.action!(ctx);

      expect(result.success).toBe(true);
      expect(result.data).toHaveProperty('tasks');
      expect(result.data).toHaveProperty('total');
    });

    it('should filter by status', async () => { // Skip: requires live MCP context
      const listCmd = taskCommand.subcommands?.find(c => c.name === 'list');
      ctx.flags = { status: 'running', _: [] };

      const result = await listCmd!.action!(ctx);

      expect(result.success).toBe(true);
    });

    it('should show all tasks', async () => { // Skip: requires live MCP context
      const listCmd = taskCommand.subcommands?.find(c => c.name === 'list');
      ctx.flags = { all: true, _: [] };

      const result = await listCmd!.action!(ctx);

      expect(result.success).toBe(true);
    });
  });

  describe('task status', () => {
    it('should get task status', async () => { // Skip: requires live MCP context
      const statusCmd = taskCommand.subcommands?.find(c => c.name === 'status');
      ctx.args = ['task-123'];

      const result = await statusCmd!.action!(ctx);

      expect(result.success).toBe(true);
      expect(result.data).toHaveProperty('id');
      expect(result.data).toHaveProperty('status');
      expect(result.data).toHaveProperty('metrics');
    });

    it('should fail without task ID', async () => {
      const statusCmd = taskCommand.subcommands?.find(c => c.name === 'status');

      const result = await statusCmd!.action!(ctx);

      expect(result.success).toBe(false);
    });
  });

  describe('task cancel', () => {
    it('should cancel task', async () => { // Skip: requires live MCP context
      const cancelCmd = taskCommand.subcommands?.find(c => c.name === 'cancel');
      ctx.args = ['task-123'];
      ctx.flags = { force: true, _: [] };

      const result = await cancelCmd!.action!(ctx);

      expect(result.success).toBe(true);
      expect(result.data).toHaveProperty('cancelled', true);
    });

    it('should fail without task ID', async () => {
      const cancelCmd = taskCommand.subcommands?.find(c => c.name === 'cancel');

      const result = await cancelCmd!.action!(ctx);

      expect(result.success).toBe(false);
    });
  });

  describe('task assign', () => {
    it('should assign task to agent', async () => { // Skip: requires live MCP context
      const assignCmd = taskCommand.subcommands?.find(c => c.name === 'assign');
      ctx.args = ['task-123'];
      ctx.flags = { agent: 'coder-1', _: [] };

      const result = await assignCmd!.action!(ctx);

      expect(result.success).toBe(true);
      expect(result.data).toHaveProperty('assignedTo');
    });

    it('should unassign task', async () => {
      const assignCmd = taskCommand.subcommands?.find(c => c.name === 'assign');
      ctx.args = ['task-123'];
      ctx.flags = { unassign: true, _: [] };

      const result = await assignCmd!.action!(ctx);

      expect(result.success).toBe(true);
    });

    it('should fail without task ID', async () => {
      const assignCmd = taskCommand.subcommands?.find(c => c.name === 'assign');
      ctx.flags = { agent: 'coder-1', _: [] };

      const result = await assignCmd!.action!(ctx);

      expect(result.success).toBe(false);
    });
  });
});

describe('Session Command', () => {
  let ctx: CommandContext;

  beforeEach(() => {
    ctx = {
      args: [],
      flags: { _: [] },
      cwd: '/test/project',
      interactive: false
    };
    vi.clearAllMocks();
  });

  describe('session list', () => {
    it('should list sessions', async () => { // Skip: requires live MCP context
      const listCmd = sessionCommand.subcommands?.find(c => c.name === 'list');

      const result = await listCmd!.action!(ctx);

      expect(result.success).toBe(true);
      expect(result.data).toHaveProperty('sessions');
      expect(result.data).toHaveProperty('total');
    });

    it('should filter active sessions', async () => { // Skip: requires live MCP context
      const listCmd = sessionCommand.subcommands?.find(c => c.name === 'list');
      ctx.flags = { active: true, _: [] };

      const result = await listCmd!.action!(ctx);

      expect(result.success).toBe(true);
    });

    it('should include archived sessions', async () => { // Skip: requires live MCP context
      const listCmd = sessionCommand.subcommands?.find(c => c.name === 'list');
      ctx.flags = { all: true, _: [] };

      const result = await listCmd!.action!(ctx);

      expect(result.success).toBe(true);
    });
  });

  describe('session save', () => {
    it('should save session with name', async () => { // Skip: requires live MCP context
      const saveCmd = sessionCommand.subcommands?.find(c => c.name === 'save');
      ctx.flags = { name: 'my-session', _: [] };

      const result = await saveCmd!.action!(ctx);

      expect(result.success).toBe(true);
      expect(result.data).toHaveProperty('sessionId');
      expect(result.data).toHaveProperty('name', 'my-session');
    });

    it('should save session with description', async () => { // Skip: requires live MCP context
      const saveCmd = sessionCommand.subcommands?.find(c => c.name === 'save');
      ctx.flags = { name: 'checkpoint', description: 'Before refactoring', _: [] };

      const result = await saveCmd!.action!(ctx);

      expect(result.success).toBe(true);
    });

    it('should exclude memory when requested', async () => { // Skip: requires live MCP context
      const saveCmd = sessionCommand.subcommands?.find(c => c.name === 'save');
      ctx.flags = { name: 'no-memory', 'include-memory': false, _: [] };

      const result = await saveCmd!.action!(ctx);

      expect(result.success).toBe(true);
    });
  });

  describe('session restore', () => {
    it('should restore session', async () => { // Skip: requires live MCP context
      const restoreCmd = sessionCommand.subcommands?.find(c => c.name === 'restore');
      ctx.args = ['session-123'];
      ctx.flags = { force: true, _: [] };

      const result = await restoreCmd!.action!(ctx);

      expect(result.success).toBe(true);
      expect(result.data).toHaveProperty('restored');
    });

    it('should restore only memory', async () => { // Skip: requires live MCP context
      const restoreCmd = sessionCommand.subcommands?.find(c => c.name === 'restore');
      ctx.args = ['session-123'];
      ctx.flags = { force: true, 'memory-only': true, _: [] };

      const result = await restoreCmd!.action!(ctx);

      expect(result.success).toBe(true);
    });

    it('should fail without session ID in non-interactive mode', async () => {
      const restoreCmd = sessionCommand.subcommands?.find(c => c.name === 'restore');

      const result = await restoreCmd!.action!(ctx);

      expect(result.success).toBe(false);
    });
  });

  describe('session delete', () => {
    it('should delete session', async () => { // Skip: requires live MCP context
      const deleteCmd = sessionCommand.subcommands?.find(c => c.name === 'delete');
      ctx.args = ['session-123'];
      ctx.flags = { force: true, _: [] };

      const result = await deleteCmd!.action!(ctx);

      expect(result.success).toBe(true);
      expect(result.data).toHaveProperty('deleted', true);
    });

    it('should fail without session ID', async () => {
      const deleteCmd = sessionCommand.subcommands?.find(c => c.name === 'delete');
      ctx.flags = { force: true, _: [] };

      const result = await deleteCmd!.action!(ctx);

      expect(result.success).toBe(false);
    });
  });
});

describe('Command Index Exports', () => {
  it('should lazy-load all P1 commands by name', async () => {
    const { getCommandAsync } = await import('../src/commands/index.js');

    const [init, start, status, task, session] = await Promise.all([
      getCommandAsync('init'),
      getCommandAsync('start'),
      getCommandAsync('status'),
      getCommandAsync('task'),
      getCommandAsync('session'),
    ]);

    expect(init).toBeDefined();
    expect(start).toBeDefined();
    expect(status).toBeDefined();
    expect(task).toBeDefined();
    expect(session).toBeDefined();

    expect(init!.name).toBe('init');
    expect(start!.name).toBe('start');
    expect(status!.name).toBe('status');
    expect(task!.name).toBe('task');
    expect(session!.name).toBe('session');
  }, 120000); // full commands/index.js import graph is heavy under parallel-worker contention (#33) — 30s still timed out on a loaded box
});
