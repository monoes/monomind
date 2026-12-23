/**
 * session_restore honours restoreMemory / restoreAgents / restoreTasks:
 * a store whose flag is false must be left untouched.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../memory/memory-initializer.js', () => ({ storeEntry: vi.fn(async () => ({})) }));

import { sessionSaveTools } from '../mcp-tools/session-tools-save.js';
import { storeEntry } from '../memory/memory-initializer.js';

const tool = (name: string) => {
  const t = sessionSaveTools.find((x) => x.name === name);
  if (!t) throw new Error(`missing tool ${name}`);
  return t;
};

let dataDir: string;
const storePath = (kind: string) => join(dataDir, kind, 'store.json');
const writeStore = (kind: string, value: unknown) => {
  mkdirSync(join(dataDir, kind), { recursive: true });
  writeFileSync(storePath(kind), JSON.stringify(value));
};
const readStore = (kind: string) => JSON.parse(readFileSync(storePath(kind), 'utf-8'));

describe('session_restore component flags', () => {
  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'session-restore-i2-'));
    vi.stubEnv('MONOMIND_DATA_DIR', dataDir);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dataDir, { recursive: true, force: true });
  });

  async function saveThenChange(): Promise<string> {
    writeStore('memory', { entries: { a: { key: 'a', value: 'old' } } });
    writeStore('tasks', { tasks: { t1: { id: 't1' } } });
    writeStore('agents', { agents: { g1: { id: 'g1' } } });
    const saved = (await tool('session_save').handler({
      name: 's',
      includeMemory: true,
      includeTasks: true,
      includeAgents: true,
    })) as { sessionId: string };
    writeStore('memory', { entries: { b: { key: 'b', value: 'new' } } });
    writeStore('tasks', { tasks: { t1: { id: 't1' }, t2: { id: 't2' } } });
    writeStore('agents', { agents: { g2: { id: 'g2' } } });
    return saved.sessionId;
  }

  it('restoreTasks:false leaves the task store unchanged', async () => {
    const sessionId = await saveThenChange();
    const result = (await tool('session_restore').handler({
      sessionId,
      restoreTasks: false,
    })) as Record<string, unknown>;
    expect(result.restored).toBe(true);
    expect(Object.keys(readStore('tasks').tasks)).toEqual(['t1', 't2']);
    expect(Object.keys(readStore('agents').agents)).toEqual(['g1']);
    expect(Object.keys(readStore('memory').entries)).toEqual(['a']);
    expect(result.components).toEqual({ memory: true, agents: true, tasks: false });
  });

  it('memory only: tasks and agents untouched', async () => {
    const sessionId = await saveThenChange();
    const result = (await tool('session_restore').handler({
      sessionId,
      restoreMemory: true,
      restoreAgents: false,
      restoreTasks: false,
    })) as Record<string, unknown>;
    expect(Object.keys(readStore('memory').entries)).toEqual(['a']);
    expect(Object.keys(readStore('tasks').tasks)).toEqual(['t1', 't2']);
    expect(Object.keys(readStore('agents').agents)).toEqual(['g2']);
    expect(result.components).toEqual({ memory: true, agents: false, tasks: false });
  });

  it('defaults restore every store', async () => {
    const sessionId = await saveThenChange();
    await tool('session_restore').handler({ sessionId });
    expect(Object.keys(readStore('tasks').tasks)).toEqual(['t1']);
    expect(Object.keys(readStore('agents').agents)).toEqual(['g1']);
    expect(Object.keys(readStore('memory').entries)).toEqual(['a']);
  });

  it.each([
    ['is refused', async () => ({ success: false, id: '', error: 'disk full' })],
    [
      'throws',
      async () => {
        throw new Error('disk full');
      },
    ],
  ])('does not report memory restored when the write %s', async (_, impl) => {
    const sessionId = await saveThenChange();
    vi.mocked(storeEntry).mockImplementationOnce(impl as never);
    const result = (await tool('session_restore').handler({ sessionId })) as {
      success: boolean;
      error: string;
      components: { memory: boolean; tasks: boolean };
    };
    expect(result.success).toBe(false);
    expect(result.components).toMatchObject({ memory: false, tasks: true });
    expect(result.error).toContain('1 of 1 memory entries');
    expect(result.error).toContain('disk full');
  });
});
