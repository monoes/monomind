/**
 * `spawnRunnerProcess` (orgrt/process-group-spawn.ts): the shared
 * process-group spawn/kill helper subprocess runners use for `--access
 * full`. Real short-lived processes; cleanup only by recorded pid.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { spawnRunnerProcess } from '../orgrt/process-group-spawn.js';
import { EXEC_TREE_ENV } from '../orgrt/process-tree-marker.js';
import { psReadsProcessTable } from './ps-probe.js';

const posix = process.platform !== 'win32';

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(fn: () => boolean, timeoutMs: number): Promise<void> {
  const start = Date.now();
  while (!fn()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor: condition never became true');
    await new Promise((r) => setTimeout(r, 15));
  }
}

async function readAll(stream: NodeJS.ReadableStream | null | undefined): Promise<string> {
  let out = '';
  for await (const c of stream ?? []) out += String(c);
  return out;
}

describe('spawnRunnerProcess', () => {
  let cleanup: number[] = [];
  afterEach(() => {
    for (const pid of cleanup) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        /* already gone */
      }
    }
    cleanup = [];
  });

  it('scoped: plain spawn, no marker, no onProcessSpawned, target kills the child', async () => {
    let called = false;
    const proc = spawnRunnerProcess(
      'sh',
      ['-c', `echo "[$${EXEC_TREE_ENV}]"; sleep 30`],
      { stdio: ['ignore', 'pipe', 'ignore'] },
      { access: 'scoped', onProcessSpawned: () => (called = true) },
    );
    const pid = proc.child.pid!;
    cleanup.push(pid);
    const firstLine = await new Promise<string>((res) =>
      proc.child.stdout!.once('data', (c) => res(String(c))),
    );
    expect(firstLine.trim()).toBe('[]');
    expect(called).toBe(false);
    proc.target.kill('SIGKILL');
    await waitFor(() => !isAlive(pid), 3000);
    proc.stop();
  });

  // reason: finds the survivor with `ps`, which a macOS Seatbelt sandbox denies (#798)
  it.runIf(posix && psReadsProcessTable('process-group-spawn'))(
    'full: marker set, onProcessSpawned reports a background survivor, target kills the whole tree',
    async () => {
      let survivors: (() => { pids: number[]; supported: boolean }) | undefined;
      let spawnedPid = 0;
      const proc = spawnRunnerProcess(
        'sh',
        ['-c', `echo "$${EXEC_TREE_ENV}"; sleep 1000 & echo $!; wait`],
        { stdio: ['ignore', 'pipe', 'ignore'] },
        {
          access: 'full',
          onProcessSpawned: (info) => {
            spawnedPid = info.pid;
            survivors = info.getBackgroundSurvivors;
          },
        },
      );
      const leader = proc.child.pid!;
      cleanup.push(leader);
      expect(spawnedPid).toBe(leader);
      let buf = '';
      await new Promise<void>((res) =>
        proc.child.stdout!.on('data', (c) => {
          buf += String(c);
          if (buf.trim().split('\n').length >= 2) res();
        }),
      );
      const [token, bgPid] = buf.trim().split('\n');
      expect(token).toMatch(/^[0-9a-f-]{36}$/);
      const bg = Number(bgPid);
      cleanup.push(bg);
      await waitFor(() => survivors!().pids.includes(bg), 3000);

      proc.target.kill('SIGKILL');
      await waitFor(() => !isAlive(bg), 3000);
      proc.stop();
      await readAll(proc.child.stdout);
    },
  );

  it('full: a spawn failure still surfaces as a child error, not a throw', async () => {
    const proc = spawnRunnerProcess(
      '/nonexistent/binary-for-test',
      [],
      { stdio: ['ignore', 'pipe', 'pipe'] },
      { access: 'full' },
    );
    const err = await new Promise<Error>((res) => proc.child.on('error', res));
    expect((err as NodeJS.ErrnoException).code).toBe('ENOENT');
    proc.target.kill('SIGTERM');
    proc.stop();
  });

  // reason: process groups and sh exist only on POSIX
  it.runIf(posix)(
    'pipes before exit: emits close once after exit when both output proxies end before child exits',
    async () => {
      // Child closes stdout+stderr by launching a background sleeper holding stdout
      // while parent destroys both proxies before the child exits.
      const proc = spawnRunnerProcess(
        'sh',
        ['-c', 'sleep 20 2>/dev/null & echo $!; sleep 0.2; exit 0'],
        { stdio: ['ignore', 'pipe', 'pipe'] },
        { access: 'scoped' },
      );
      cleanup.push(proc.child.pid!);
      const bgPid = Number(
        (
          await new Promise<string>((res) => proc.child.stdout!.once('data', (c) => res(String(c))))
        ).trim(),
      );
      cleanup.push(bgPid);

      const events: string[] = [];
      let closeCount = 0;
      proc.child.on('exit', () => events.push('exit'));
      const closeP = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((res) => {
        proc.child.on('close', (code, signal) => {
          closeCount += 1;
          events.push('close');
          res({ code, signal });
        });
      });

      // Destroy both proxies while the child is still running (before 'exit').
      proc.child.stdout!.destroy();
      proc.child.stderr!.destroy();

      const res = await Promise.race([
        closeP,
        new Promise<never>((_, rej) =>
          setTimeout(
            () => rej(new Error('close never fired after proxies ended before exit')),
            3000,
          ),
        ),
      ]);
      // Give any duplicate close event a chance to arrive.
      await new Promise((r) => setTimeout(r, 150));
      proc.stop();

      expect(res.code).toBe(0);
      expect(res.signal).toBeNull();
      expect(closeCount).toBe(1);
      expect(events).toEqual(['exit', 'close']);
    },
    8000,
  );

  // reason: process groups and sh exist only on POSIX
  it.runIf(posix)(
    'exit before pipes: emits close once after exit when a background job holds stdout open',
    async () => {
      const proc = spawnRunnerProcess(
        'sh',
        ['-c', 'sleep 20 & echo $!; exit 0'],
        { stdio: ['ignore', 'pipe', 'pipe'] },
        { access: 'scoped' },
      );
      cleanup.push(proc.child.pid!);
      let buf = '';
      proc.child.stdout!.on('data', (c: Buffer) => {
        buf += c.toString();
      });
      proc.child.stderr!.on('data', () => {});

      const events: string[] = [];
      let closeCount = 0;
      proc.child.on('exit', () => events.push('exit'));
      const closeP = new Promise<number | null>((res) => {
        proc.child.on('close', (code) => {
          closeCount += 1;
          events.push('close');
          res(code);
        });
      });

      const code = await Promise.race([
        closeP,
        new Promise<never>((_, rej) =>
          setTimeout(() => rej(new Error('close never fired when exit preceded pipe end')), 3000),
        ),
      ]);
      const bgPid = Number(buf.trim());
      if (Number.isFinite(bgPid) && bgPid > 0) cleanup.push(bgPid);
      await new Promise((r) => setTimeout(r, 150));
      proc.stop();

      expect(code).toBe(0);
      expect(closeCount).toBe(1);
      expect(events).toEqual(['exit', 'close']);
    },
    8000,
  );

  // reason: process groups and sh exist only on POSIX
  it.runIf(posix)(
    'unread stderr exceeding highWaterMark still emits close once after child exit',
    async () => {
      const proc = spawnRunnerProcess(
        process.execPath,
        [
          '-e',
          'const fs = require("node:fs"); const { spawn } = require("node:child_process"); const bg = spawn(process.execPath, ["-e", "setTimeout(() => {}, 20000)"], { stdio: ["ignore", "ignore", "inherit"], detached: true }); bg.unref(); console.log(bg.pid); fs.writeSync(2, "a".repeat(48 * 1024)); setTimeout(() => { fs.writeSync(2, "b".repeat(48 * 1024)); process.exit(0); }, 40);',
        ],
        { stdio: ['ignore', 'pipe', 'pipe'] },
        { access: 'scoped' },
      );
      cleanup.push(proc.child.pid!);
      let out = '';
      proc.child.stdout!.on('data', (c: Buffer) => {
        out += c.toString();
      });
      // Intentionally attach no consumer to proc.child.stderr.
      let closeCount = 0;
      const code = await Promise.race([
        new Promise<number | null>((res) => {
          proc.child.on('close', (c) => {
            closeCount += 1;
            res(c);
          });
        }),
        new Promise<never>((_, rej) =>
          setTimeout(
            () => rej(new Error('close never fired with unread backpressured stderr')),
            3000,
          ),
        ),
      ]);
      const bgPid = Number(out.trim());
      if (Number.isFinite(bgPid) && bgPid > 0) cleanup.push(bgPid);
      await new Promise((r) => setTimeout(r, 100));
      proc.stop();

      expect(code).toBe(0);
      expect(closeCount).toBe(1);
    },
    8000,
  );
});
