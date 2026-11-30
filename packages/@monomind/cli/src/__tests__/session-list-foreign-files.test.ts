// The sessions folder also holds the session hooks' files (`current.json`,
// `session-<time>.json`). `session list` showed each as a blank row with
// "Invalid Date", and enough of them pushed saved sessions out of the list.

import * as fs from 'node:fs';
import * as os from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sessionTools } from '../mcp-tools/session-tools.js';
import { getMonomindDataRoot } from '../utils/paths.js';

const ORIGINAL_CWD = process.env.MONOMIND_CWD;
const ORIGINAL_DATA = process.env.MONOMIND_DATA_DIR;
let root = '';

const call = async <T>(name: string, input: Record<string, unknown> = {}): Promise<T> => {
  const tool = sessionTools.find((t) => t.name === name);
  if (!tool) throw new Error(`no tool ${name}`);
  return (await tool.handler(input)) as T;
};

beforeAll(async () => {
  root = fs.mkdtempSync(join(os.tmpdir(), 'mm-session-list-'));
  process.env.MONOMIND_CWD = root;
  delete process.env.MONOMIND_DATA_DIR;
  await call('session_save', { name: 'saved one' });
  const dir = join(getMonomindDataRoot(), 'sessions');
  // Newer than the saved session: they must not take its place in the page.
  const later = new Date(Date.now() + 60_000);
  const hook = { id: 'session-1', startedAt: '2026-11-01T00:00:00Z', metrics: {} };
  const files: Record<string, unknown> = {
    'current.json': hook,
    'session-1.json': hook,
    'session-2.json': hook,
    'empty.json': {},
    'null.json': null,
  };
  for (const [name, body] of Object.entries(files)) {
    fs.writeFileSync(join(dir, name), JSON.stringify(body));
    fs.utimesSync(join(dir, name), later, later);
  }
});

afterAll(() => {
  if (ORIGINAL_CWD === undefined) delete process.env.MONOMIND_CWD;
  else process.env.MONOMIND_CWD = ORIGINAL_CWD;
  if (ORIGINAL_DATA !== undefined) process.env.MONOMIND_DATA_DIR = ORIGINAL_DATA;
});

describe('session list with other files in the sessions folder', () => {
  it.each(['date', 'name', 'size'])('lists only saved sessions, sorted by %s', async (sortBy) => {
    const res = await call<{ sessions: Array<{ name: string }>; total: number }>('session_list', {
      sortBy,
      limit: 1,
    });

    expect(res.sessions.map((s) => s.name)).toEqual(['saved one']);
    expect(res.total).toBe(1);
  });

  it('describes the saved session as the most recent one', async () => {
    expect(await call('session_info')).toMatchObject({ name: 'saved one' });
  });
});
