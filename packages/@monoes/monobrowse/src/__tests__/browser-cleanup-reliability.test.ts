import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { sweepTestBrowsers } from './setup/isolated-tmpdir.global.js';

describe('browser cleanup reliability', () => {
  const dirs: string[] = [];
  const pids: number[] = [];

  afterEach(() => {
    vi.restoreAllMocks();
    for (const pid of pids.splice(0)) {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          /* already dead */
        }
      }
    }
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it('closeBrowser signals both the browser PID and its detached process group on POSIX', async () => {
    if (process.platform === 'win32') return;
    vi.resetModules();
    const tmp = mkdtempSync(join(tmpdir(), 'mb-pgid-'));
    dirs.push(tmp);
    const sessionsDir = join(tmp, '.monomind', 'monobrowse', 'sessions');
    mkdirSync(sessionsDir, { recursive: true });
    writeFileSync(
      join(sessionsDir, '9341.json'),
      JSON.stringify({ port: 9341, pid: 44444, launched: true, savedAt: Date.now() }),
    );
    vi.spyOn(process, 'cwd').mockReturnValue(tmp);
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true as never);

    const { closeBrowser } = await import('../browser/browser-lifecycle.js');
    await closeBrowser(null, 9341);

    expect(killSpy).toHaveBeenCalledWith(44444, 'SIGKILL');
    expect(killSpy).toHaveBeenCalledWith(-44444, 'SIGKILL');
  });

  it('closeCommand falls back to closeBrowser(null, port) when connectToTarget fails on a persisted launched session', async () => {
    vi.resetModules();
    const closeBrowser = vi.fn(async () => {});
    const removeSessionRecord = vi.fn(async () => {});
    const clearRefCache = vi.fn(async () => {});
    vi.doMock('../index.js', () => ({
      connectToTarget: vi.fn(async () => {
        throw new Error('ECONNREFUSED');
      }),
      closeBrowser,
      loadSessionRecord: vi.fn(async () => ({
        port: 9342,
        pid: 55555,
        launched: true,
        savedAt: Date.now(),
      })),
      loadLegacySessionRecord: vi.fn(async () => null),
      removeSessionRecord,
      clearRefCache,
    }));

    try {
      const { closeCommand } = await import('../cli/commands-session.js');
      const { session } = await import('../cli/session.js');
      session.client = null;
      session.port = 0;
      await closeCommand.action!({
        args: [],
        flags: { _: [], port: 9342 },
        cwd: process.cwd(),
        interactive: false,
      });
      expect(closeBrowser).toHaveBeenCalledWith(null, 9342);
      expect(removeSessionRecord).toHaveBeenCalledWith(9342);
    } finally {
      vi.doUnmock('../index.js');
    }
  });

  it('sweepTestBrowsers kills detached processes using a profile dir under the test TMPDIR', async () => {
    if (process.platform === 'win32') return;
    const root = mkdtempSync(join(tmpdir(), 'mb-sweep-'));
    dirs.push(root);
    const profileDir = join(root, 'monomind-browser-9999-test');
    mkdirSync(profileDir, { recursive: true });

    const child = spawn(
      process.execPath,
      ['-e', 'setInterval(() => {}, 1000)', '--', `--user-data-dir=${profileDir}`],
      { detached: true, stdio: 'ignore' },
    );
    child.unref();
    expect(child.pid).toBeDefined();
    pids.push(child.pid!);

    // Alive before sweep.
    expect(() => process.kill(child.pid!, 0)).not.toThrow();

    const killed = sweepTestBrowsers(root);
    expect(killed).toContain(child.pid!);

    // Dead shortly after sweep.
    const deadline = Date.now() + 2000;
    let alive = true;
    while (alive && Date.now() < deadline) {
      try {
        process.kill(child.pid!, 0);
        await new Promise((r) => setTimeout(r, 25));
      } catch {
        alive = false;
      }
    }
    expect(alive).toBe(false);
  });
});
