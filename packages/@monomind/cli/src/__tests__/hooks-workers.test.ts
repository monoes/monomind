/**
 * Tests for src/commands/hooks-workers.ts: the CLI "hooks worker list" and
 * "hooks worker run <name>" subcommands, which wrap the real WorkerManager
 * exported by @monoes/hooks.
 *
 * The workers' own internal logic (all 15 built-in workers) is already
 * covered by packages/@monomind/hooks/__tests__/workers.test.ts. This file
 * only covers the CLI layer on top: listing WORKER_CONFIGS correctly,
 * running a worker end to end against a real temp project directory, and
 * the error path for an unknown worker name.
 */

import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WORKER_CONFIGS, WorkerPriority } from '@monoes/hooks';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { workerCommand } from '../commands/hooks-workers.js';
import type { CommandContext } from '../types.js';

function makeCtx(
  args: string[],
  flags: Record<string, unknown> = {},
  cwd?: string,
): CommandContext {
  return {
    args,
    flags: { _: [], ...flags },
    cwd: cwd ?? process.cwd(),
    interactive: false,
  };
}

const workerListCommand = workerCommand.subcommands?.find((c) => c.name === 'list')!;
const workerRunCommand = workerCommand.subcommands?.find((c) => c.name === 'run')!;

describe('hooks worker (parent command)', () => {
  it('registers exactly the list and run subcommands', () => {
    const names = (workerCommand.subcommands ?? []).map((c) => c.name);
    expect(names.sort()).toEqual(['list', 'run']);
  });

  it('top-level action prints usage and succeeds', async () => {
    const result = await workerCommand.action?.(makeCtx([]));
    expect(result?.success).toBe(true);
  });
});

describe('hooks worker list', () => {
  it('lists all registered @monoes/hooks workers with priority and enabled state', async () => {
    const result = await workerListCommand.action?.(makeCtx([]));
    expect(result?.success).toBe(true);

    const data = result?.data as {
      workers: Array<{ name: string; priority: string; enabled: string; description: string }>;
      total: number;
    };

    // Cross-check against the real package export so this test can't
    // silently drift from the source of truth if a worker is added/removed.
    // The workspace @monoes/hooks has 9 on-demand workers (health, ddd,
    // security, cache, map, audit, consolidate, progress, reflexion). CLI's
    // package.json uses workspace:* so this test sees the real registry, not
    // the stale published 1.0.1 with 14 entries.
    const expectedNames = Object.keys(WORKER_CONFIGS);
    expect(data.total).toBe(expectedNames.length);
    expect(data.workers.length).toBe(expectedNames.length);
    expect(expectedNames.length).toBe(9);

    const listedNames = data.workers.map((w) => w.name).sort();
    expect(listedNames).toEqual([...expectedNames].sort());

    // Priority is rendered through WorkerPriority[...] (numeric enum -> name)
    // and enabled is rendered as 'yes'/'no' strings.
    const health = data.workers.find((w) => w.name === 'health')!;
    expect(health.priority).toBe(WorkerPriority[WORKER_CONFIGS.health.priority]);
    expect(health.enabled).toBe(WORKER_CONFIGS.health.enabled ? 'yes' : 'no');
    expect(health.description).toBe(WORKER_CONFIGS.health.description);

    const cache = data.workers.find((w) => w.name === 'cache')!;
    expect(cache.priority).toBe(WorkerPriority[WORKER_CONFIGS.cache.priority]);
  });

  it('--format json prints only the JSON document on stdout', async () => {
    const chunks: string[] = [];
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation((s: string | Uint8Array) => {
      chunks.push(String(s));
      return true;
    });
    try {
      const result = await workerListCommand.action?.(makeCtx([], { format: 'json' }));
      expect(result?.success).toBe(true);
    } finally {
      spy.mockRestore();
    }
    const doc = JSON.parse(chunks.join(''));
    expect(doc.total).toBe(Object.keys(WORKER_CONFIGS).length);
    expect(doc.workers.map((w: { name: string }) => w.name).sort()).toEqual(
      Object.keys(WORKER_CONFIGS).sort(),
    );
  });
});

describe('hooks worker run', () => {
  let dir: string;
  let originalCwd: () => string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'hooks-worker-run-test-'));
    originalCwd = process.cwd;
    process.cwd = () => dir;
  });

  afterEach(() => {
    process.cwd = originalCwd;
    rmSync(dir, { recursive: true, force: true });
  });

  it('runs the "health" worker end-to-end against a real temp project dir', async () => {
    const result = await workerRunCommand.action?.(makeCtx(['health'], { format: 'json' }));

    expect(result?.success).toBe(true);
    expect(result?.exitCode).toBeUndefined();

    const data = result?.data as {
      worker: string;
      success: boolean;
      duration: number;
      data?: { status: string; memory: { usedPct: number } };
    };
    expect(data.worker).toBe('health');
    expect(data.success).toBe(true);
    expect(typeof data.duration).toBe('number');
    expect(data.data?.status).toMatch(/healthy|warning|critical/);
    expect(typeof data.data?.memory.usedPct).toBe('number');

    // ensureMetricsDir() is called by the command itself before runWorker(),
    // so .monomind/metrics/ must exist under the temp project root afterward
    // even though runWorker() alone does not create it.
    expect(existsSync(join(dir, '.monomind', 'metrics'))).toBe(true);
  });

  it('runs the "ddd" worker end-to-end (empty temp dir still succeeds, reports no progress)', async () => {
    const result = await workerRunCommand.action?.(makeCtx(['ddd'], { format: 'json' }));

    expect(result?.success).toBe(true);
    const data = result?.data as { worker: string; success: boolean; data?: { progress?: number } };
    expect(data.worker).toBe('ddd');
    expect(data.success).toBe(true);
    // The temp dir created by mkdtempSync has no source files, so the
    // ddd worker reports 0 domain progress rather than throwing.
    expect(typeof data.data?.progress).toBe('number');
  });

  it('accepts the worker name via positional arg or --name flag identically', async () => {
    const viaArg = await workerRunCommand.action?.(makeCtx(['health'], { format: 'json' }));
    const viaFlag = await workerRunCommand.action?.(
      makeCtx([], { name: 'health', format: 'json' }),
    );

    const argData = viaArg?.data as { worker: string; success: boolean };
    const flagData = viaFlag?.data as { worker: string; success: boolean };
    expect(argData.worker).toBe('health');
    expect(flagData.worker).toBe('health');
    expect(argData.success).toBe(true);
    expect(flagData.success).toBe(true);
  });

  it('fails cleanly, without crashing, when no worker name is given', async () => {
    const result = await workerRunCommand.action?.(makeCtx([]));
    expect(result?.success).toBe(false);
    expect(result?.exitCode).toBe(1);
  });

  it('fails cleanly, without crashing, for an unknown worker name', async () => {
    const result = await workerRunCommand.action?.(makeCtx(['nonexistent-worker-name']));
    expect(result?.success).toBe(false);
    expect(result?.exitCode).toBe(1);
  });
});
