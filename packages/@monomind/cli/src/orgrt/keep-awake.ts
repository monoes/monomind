// packages/@monomind/cli/src/orgrt/keep-awake.ts
/**
 * Keeps the computer awake while an org run is active: `caffeinate` on macOS,
 * `systemd-inhibit` on Linux where present, nothing elsewhere. One inhibitor
 * per process, whatever the number of runs. It watches this process's pid, so
 * it also ends when the process crashes. Started by absolute path only: a PATH
 * an org role can change must not pick the binary. It cannot stop a closed lid
 * or a thermal sleep; host-suspend.ts covers those. MONOMIND_KEEP_AWAKE=0
 * turns it off.
 */
import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';

export interface KeepAwakeDeps {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  pid: number;
  exists: (path: string) => boolean;
  spawn: typeof spawn;
  /** Ends the inhibitor's process group. */
  kill: (pid: number) => void;
  log: (line: string) => void;
}

const defaults = (): KeepAwakeDeps => ({
  platform: process.platform,
  env: process.env,
  pid: process.pid,
  exists: existsSync,
  spawn,
  kill: (pid) => process.kill(-pid, 'SIGTERM'),
  log: (line) => console.error(line),
});

function command(d: KeepAwakeDeps): [string, string[]] | undefined {
  if (d.platform === 'darwin') return ['/usr/bin/caffeinate', ['-is', '-w', String(d.pid)]];
  if (d.platform !== 'linux') return undefined;
  const find = (name: string) => [`/usr/bin/${name}`, `/bin/${name}`].find(d.exists);
  const inhibit = find('systemd-inhibit');
  const tail = find('tail');
  if (!inhibit || !tail) return undefined;
  return [
    inhibit,
    [
      '--what=sleep:idle',
      '--who=monomind',
      '--why=an org run is active',
      '--mode=block',
      // systemd-inhibit holds the lock for as long as this command runs.
      tail,
      `--pid=${d.pid}`,
      '-f',
      '/dev/null',
    ],
  ];
}

export class KeepAwake {
  private holders = 0;
  private stop?: () => void;

  constructor(private readonly deps: KeepAwakeDeps = defaults()) {}

  /** Holds the computer awake until the returned release. */
  hold(): () => void {
    if (this.holders++ === 0) this.stop = this.start();
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      if (--this.holders === 0) this.stop?.();
    };
  }

  private start(): (() => void) | undefined {
    const d = this.deps;
    const { env } = d;
    if (/^(0|false|off)$/i.test(env.MONOMIND_KEEP_AWAKE ?? '')) return undefined;
    if (env.VITEST || env.NODE_ENV === 'test') return undefined;
    const cmd = command(d);
    if (!cmd) return undefined;
    let done = false;
    const failed = (why: string): void => {
      if (done) return;
      done = true;
      d.log(`org: could not keep the computer awake (${cmd[0]}: ${why})`);
    };
    let child: ChildProcess;
    try {
      child = d.spawn(cmd[0], cmd[1], {
        detached: true, // its own group, so stopping also ends systemd-inhibit's child
        stdio: 'ignore',
        env: { PATH: '/usr/bin:/bin' },
      });
    } catch (err) {
      failed(err instanceof Error ? err.message : String(err));
      return undefined;
    }
    child.on('error', (err) => failed(err.message));
    child.on('exit', (code) => {
      if (code) failed(`exit ${code}`);
      done = true;
    });
    child.unref();
    return () => {
      const { pid } = child;
      if (done || !pid) return;
      done = true;
      try {
        d.kill(pid);
      } catch {
        /* already gone */
      }
    };
  }
}

export const keepAwake = new KeepAwake();
