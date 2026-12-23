/**
 * Results must say what they are: records that start no process, counts of live
 * records, a session that holds only the legacy memory file, and failures that
 * carry only `error`.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('../memory/memory-bridge.js', () => ({
  bridgeSessionStart: vi.fn(async () => ({ success: true })),
}));

import { callMCPTool } from '../mcp-client.js';
import { agentPoolTools } from '../mcp-tools/agent-tools-pool.js';
import { hooksSessionRestore } from '../mcp-tools/hooks-session.js';
import { asFailure } from '../mcp-tools/result-failure.js';
import { sessionSaveTools } from '../mcp-tools/session-tools-save.js';

type Result = Record<string, any>;

beforeAll(() => {
  const dir = mkdtempSync(join(tmpdir(), 'record-honesty-'));
  vi.stubEnv('MONOMIND_CWD', dir);
  vi.stubEnv('MONOMIND_DATA_DIR', join(dir, 'data'));
});

const writeData = (kind: string, text: string) => {
  const dir = join(process.env.MONOMIND_DATA_DIR as string, kind);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'store.json'), text);
};

describe('agent_pool scale', () => {
  it('says the added agents are records with no process', async () => {
    const pool = agentPoolTools.find((t) => t.name === 'agent_pool');
    const result = (await pool!.handler({ action: 'scale', targetSize: 2 })) as Result;
    expect(result.added).toHaveLength(2);
    expect(result.note).toContain('no process was started');
  });
});

describe('hooks_session-restore', () => {
  it('words its counts as live records and keeps the old fields', async () => {
    const result = (await hooksSessionRestore.handler({})) as Result;
    const state = result.restoredState;
    expect(state.liveAgentRecords).toBe(state.agentsRestored);
    expect(state.liveTaskRecords).toBe(state.tasksRestored);
    expect(result.note).toContain('nothing was restored');
  });
});

describe('session_save', () => {
  const save = async (input: Result) =>
    (await sessionSaveTools[0].handler({ name: 's', ...input })) as Result;

  it('says that included memory is the legacy store only', async () => {
    writeData('memory', JSON.stringify({ entries: { a: {} } }));
    const result = await save({ includeMemory: true });
    expect(result.success).toBeUndefined();
    expect(result.memoryNote).toContain('memory/store.json');
    expect(result.memoryNote).toContain('SQLite memory is NOT in this session');
  });

  it('reports a store it could not read', async () => {
    writeData('tasks', '{ not json');
    const result = await save({ includeTasks: true });
    expect(result.success).toBe(false);
    expect(result.error).toContain('tasks');
    expect(result.sessionId).toBeTruthy();
  });
});

describe('a result with a top-level error and no success', () => {
  it.each([
    [{ error: 'boom' }],
    [{ agentId: 'x', error: 'Agent not found' }],
    [{ error: true, message: 'path is required' }],
    [{ results: [], error: 'query is required' }],
  ])('is a failure: %j', (result) => {
    expect(asFailure(result)).toEqual({ ...result, success: false });
  });

  it.each([
    [{ success: true, error: 'one of three stores failed' }],
    [{ success: false, error: 'x' }],
    [{ rows: [{ error: 'row failed' }] }],
    [[{ error: 'row' }]],
    [{ error: 0 }],
    [{ error: null }],
    [{ error: '' }],
    [{ available: false, error: 'Memory bridge not available' }],
    [{ content: [], error: 'x' }],
    ['error'],
  ])('is left alone: %j', (result) => {
    expect(asFailure(result)).toBe(result);
  });

  it('is applied at callMCPTool', async () => {
    const result = await callMCPTool<Result>('agent_health', { agentId: 'nobody' });
    expect(result).toMatchObject({ success: false, error: 'Agent not found' });
  });
});
