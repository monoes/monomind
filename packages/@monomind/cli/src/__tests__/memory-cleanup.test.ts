/**
 * #909: `memory cleanup` lists the rows and directories known tests left
 * behind, and deletes the rows only with `--apply`.
 *
 * The fixture rows are made by the same `memory_feedback` call that
 * tests/security/memory-tools-validation.test.ts used to run against a real store.
 */

import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { memoryCommand } from '../commands/memory.js';
import { memoryTools } from '../mcp-tools/memory-tools.js';
import { bridgeListEntries, shutdownBridge } from '../memory/memory-bridge.js';
import type { CommandContext } from '../types.js';

const ORIGINAL_CWD = process.cwd();
let root = '';
const leftover = () => join(root, '.tmp-retrieval-quality-4mL4Ud');

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'mm-cleanup-'));
  mkdirSync(join(root, '.monomind'), { recursive: true });
  mkdirSync(leftover());
  mkdirSync(join(root, '.tmp-something-of-mine'));
  vi.stubEnv('MONOMIND_GLOBAL_BRAIN_DIR', join(root, 'global-brain'));
  vi.stubEnv('MONOMIND_NO_LOCAL_EMBEDDINGS', '1');
  vi.stubEnv('MONOMIND_CWD', root);
  process.chdir(root);

  const feedback = memoryTools.find((t) => t.name === 'memory_feedback')!;
  // The record's key is a millisecond timestamp: space the calls so none collide.
  const send = async (input: Record<string, unknown>) => {
    await feedback.handler(input);
    await new Promise((done) => setTimeout(done, 5));
  };
  await send({ taskId: 'test-clamp-high-1753000000001', entryIds: ['fake-id'], quality: 5 });
  await send({ taskId: 'test-clamp-low-1753000000002', entryIds: ['fake-id'], quality: -1 });
  // Real feedback, and look-alikes that only share part of the fixture's shape.
  await send({ taskId: 'release-42', entryIds: ['fake-id'], success: true });
  await send({ taskId: 'test-clamp-high-1753000000003', entryIds: ['entry-real'], quality: 1 });
});

afterAll(async () => {
  await shutdownBridge();
  process.chdir(ORIGINAL_CWD);
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

type Report = {
  applied: boolean;
  rows: Array<{ store: string; key: string; reason: string }>;
  deleted: number;
  directories: string[];
};

async function cleanup(flags: Record<string, unknown> = {}): Promise<Report> {
  const command = memoryCommand.subcommands?.find((c) => c.name === 'cleanup');
  if (!command?.action) throw new Error('memory cleanup is not registered');
  const ctx = {
    args: [],
    flags: { _: [], format: 'json', ...flags },
    cwd: root,
    interactive: false,
  };
  const result = await command.action(ctx as unknown as CommandContext);
  expect(result?.success).toBe(true);
  return result!.data as Report;
}

const feedbackKeys = async () =>
  (await bridgeListEntries({ namespace: 'feedback', limit: 100 }))!.entries.map((e) => e.key);

describe('memory cleanup', () => {
  it('lists the test artefacts and changes nothing by default', async () => {
    const before = await feedbackKeys();
    expect(before).toHaveLength(8); // a record and a ledger row per call

    const report = await cleanup();

    expect(report.applied).toBe(false);
    expect(report.deleted).toBe(0);
    expect(report.rows.map((r) => r.store)).toEqual(['project', 'project', 'project', 'project']);
    const listed = report.rows.map((r) => r.key).sort();
    expect(listed.filter((k) => k.startsWith('applied_test-clamp-'))).toEqual([
      'applied_test-clamp-high-1753000000001',
      'applied_test-clamp-low-1753000000002',
    ]);
    expect(listed.filter((k) => k.startsWith('feedback_task_'))).toHaveLength(2);
    expect(report.directories).toEqual([leftover()]);
    expect(await feedbackKeys()).toEqual(before);
  });

  it('deletes only the listed rows with --apply, and never a directory', async () => {
    const listed = (await cleanup()).rows.map((r) => r.key);
    const before = await feedbackKeys();

    const report = await cleanup({ apply: true });

    expect(report).toMatchObject({ applied: true, deleted: 4 });
    expect((await feedbackKeys()).sort()).toEqual(before.filter((k) => !listed.includes(k)).sort());
    expect(existsSync(leftover())).toBe(true);
    expect((await cleanup()).rows).toEqual([]);
  });
});
