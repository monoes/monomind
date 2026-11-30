import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const writes = vi.hoisted(() => [] as { path: string; options: unknown }[]);

vi.mock('node:fs/promises', async (orig) => {
  const real = await orig<typeof import('node:fs/promises')>();
  return {
    ...real,
    writeFile: (async (path: string, data: string, options?: unknown) => {
      writes.push({ path: String(path), options });
      return real.writeFile(path, data, options as Parameters<typeof real.writeFile>[2]);
    }) as typeof real.writeFile,
  };
});

vi.mock('../cli/session.js', async (orig) => ({
  ...(await orig<typeof import('../cli/session.js')>()),
  getBrowser: async () => ({ listSessions: async () => ['old-sec'] }),
}));

describe('session files are written owner-only', () => {
  let home: string;
  const savedHome = process.env.HOME;

  beforeEach(async () => {
    writes.length = 0;
    home = await mkdtemp(join(tmpdir(), 'mb-home-sec-'));
    process.env.HOME = home;
    vi.resetModules();
  });
  afterEach(async () => {
    process.env.HOME = savedHome;
    await rm(home, { recursive: true, force: true });
  });

  it('state rename writes the renamed session file as 0600', async () => {
    const dir = join(home, '.monomind', 'browser-sessions');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'old-sec.json'), JSON.stringify({ name: 'old-sec', marker: 1 }));
    const { stateCommand } = await import('../cli/commands-context.js');

    const res = await stateCommand.action!({
      args: ['rename', 'old-sec', 'new-sec'],
      flags: { _: [] },
      cwd: home,
      interactive: false,
    });

    expect(res?.success).toBe(true);
    const renamed = join(dir, 'new-sec.json');
    expect((await stat(renamed)).mode & 0o777).toBe(0o600);
    expect(JSON.parse(await readFile(renamed, 'utf8'))).toMatchObject({
      name: 'new-sec',
      marker: 1,
    });
  });

  it('platform disconnect writes sessions.json with an owner-only mode from the start', async () => {
    await mkdir(join(home, '.monomind'), { recursive: true });
    const file = join(home, '.monomind', 'sessions.json');
    const entry = { id: 'x:sec', platform: 'x', username: 'sec', cookies: '[]', userAgent: 'ua' };
    await writeFile(file, JSON.stringify([entry]));
    writes.length = 0;
    const { createPlatformCommand } = await import('../cli/platform.js');
    vi.spyOn(console, 'log').mockImplementation(() => {});

    await createPlatformCommand().parseAsync(['disconnect', 'x:sec'], { from: 'user' });

    const write = writes.find((w) => w.path === file);
    expect(write?.options).toMatchObject({ mode: 0o600 });
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual([]);
  });
});
