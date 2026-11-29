import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Handler = (params: Record<string, unknown>) => void;

const handlers = new Map<string, Handler>();
const seen: { dir?: string; mode?: number } = {};
/** wait --download has no click of its own: the download starts on its own. */
let waitMode = false;

/** Simulates Chrome finishing a download into the staging dir it was given. */
async function finishDownload(): Promise<void> {
  const dir = seen.dir as string;
  seen.mode = (await stat(dir)).mode & 0o777;
  await writeFile(join(dir, 'file.bin'), 'marker');
  handlers.get('Browser.downloadWillBegin')?.({ guid: 'g1' });
  handlers.get('Browser.downloadProgress')?.({ guid: 'g1', state: 'completed' });
}

const client = {
  on: (event: string, fn: Handler) => {
    handlers.set(event, fn);
    return () => handlers.delete(event);
  },
  send: async (method: string, params: Record<string, unknown>) => {
    if (method === 'Browser.setDownloadBehavior') {
      seen.dir = params.downloadPath as string;
      if (waitMode) setTimeout(() => void finishDownload(), 0);
    }
    if (method === 'Runtime.callFunctionOn') await finishDownload();
    return { result: {} };
  },
};

vi.mock('../cli/session.js', async (orig) => ({
  ...(await orig<typeof import('../cli/session.js')>()),
  ensureConnected: async () => ({ client, sessionId: 's1' }),
  getBrowser: async () => ({}),
  resolveElementObjectId: async () => 'obj-1',
}));

const { downloadCommand } = await import('../cli/commands-files.js');
const { waitCommand } = await import('../cli/commands-navigate.js');

describe('download staging directory', () => {
  let out: string;
  beforeEach(async () => {
    handlers.clear();
    seen.dir = undefined;
    seen.mode = undefined;
    out = await mkdtemp(join(tmpdir(), 'mb-dl-sec-'));
  });
  afterEach(async () => {
    await rm(out, { recursive: true, force: true });
  });

  it('download stages into a fresh 0700 dir with a random name', async () => {
    waitMode = false;
    const target = join(out, 'saved.bin');
    const ctx = {
      args: ['#link', target],
      flags: { _: [], timeout: 5000 },
      cwd: out,
      interactive: false,
    };
    const res = await downloadCommand.action!(ctx);
    expect(res?.success).toBe(true);
    expect(await readFile(target, 'utf8')).toBe('marker');
    expect(seen.mode).toBe(0o700);
    expect(basename(seen.dir as string)).toMatch(/^mm-download-[A-Za-z0-9]{6}$/);
  });

  it('wait --download stages into a fresh 0700 dir with a random name', async () => {
    waitMode = true;
    const target = join(out, 'waited.bin');
    const ctx = {
      args: [],
      flags: { _: [], download: target, timeout: 5000 },
      cwd: out,
      interactive: false,
    };
    const res = await waitCommand.action!(ctx);
    expect(res?.success).toBe(true);
    expect(await readFile(target, 'utf8')).toBe('marker');
    expect(seen.mode).toBe(0o700);
    expect(basename(seen.dir as string)).toMatch(/^mm-dl-wait-[A-Za-z0-9]{6}$/);
  });
});
