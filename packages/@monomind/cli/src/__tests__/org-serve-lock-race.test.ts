/**
 * Claiming the `org serve` lock is one step. Two daemons started at once (a
 * supervisor and a shell, both waking from a sleep) must not both pass the
 * check, and a beat must not overwrite an owner that claimed meanwhile.
 * Both tests use real processes, so nothing here can be faked by one event loop.
 */
import { type ChildProcess, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { OrgDaemon } from '../orgrt/daemon.js';

const PACKAGE = fileURLToPath(new URL('../..', import.meta.url));
const src = (file: string): string => pathToFileURL(join(PACKAGE, 'src', file)).href;

let cwd: string;
const children: ChildProcess[] = [];
const heartbeatPath = (): string => join(cwd, '.monomind', 'serve-heartbeat.json');
const holder = (): number => JSON.parse(readFileSync(heartbeatPath(), 'utf8')).pid;

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'serve-lock-race-'));
  mkdirSync(join(cwd, '.monomind'), { recursive: true });
});
afterEach(async () => {
  await Promise.all(
    children.splice(0).map((c) => {
      if (c.exitCode !== null || c.signalCode !== null) return undefined;
      c.kill('SIGKILL');
      return new Promise((r) => c.once('exit', r));
    }),
  );
  rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/** Runs `code` in a real node process that can import the TypeScript sources. */
function run(name: string, code: string): ChildProcess {
  const script = join(cwd, `${name}.mjs`);
  writeFileSync(script, code);
  const child = spawn(process.execPath, ['--import', 'tsx', script], {
    cwd: PACKAGE,
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  children.push(child);
  return child;
}
const message = <T>(child: ChildProcess): Promise<T> =>
  new Promise((resolve, reject) => {
    child.once('message', (m) => resolve(m as T));
    child.once('exit', (code) => reject(new Error(`child exited with ${code}`)));
  });

describe('two `org serve` started at once', () => {
  it('one serves; the other fails, naming it', async () => {
    // Left by a daemon that is gone: both contenders may replace it.
    writeFileSync(
      heartbeatPath(),
      JSON.stringify({ pid: 999_999_999, updatedAt: new Date().toISOString() }),
    );
    const serve = `
      import { serveAction } from '${src('commands/org-serve.ts')}';
      process.on('message', async (startAt) => { // the listener keeps it alive
        while (Date.now() < startAt) {}
        const cwd = ${JSON.stringify(cwd)};
        process.send(await serveAction({ cwd, flags: { crossProcess: false }, args: [] }));
      });
      process.send('ready');
    `;
    const daemons = [run('a', serve), run('b', serve)];
    await Promise.all(daemons.map((d) => message(d)));
    const results: Array<{ child: ChildProcess; success: boolean; message?: string }> = [];
    for (const child of daemons)
      child.on('message', (m) => results.push({ child, ...(m as { success: boolean }) }));
    const startAt = Date.now() + 200;
    for (const child of daemons) child.send(startAt);
    // The winner keeps serving, so only the loser ever answers.
    await expect.poll(() => results.length, { timeout: 20_000 }).toBe(1);
    await new Promise((r) => setTimeout(r, 1_000));
    expect(results).toHaveLength(1);
    const [loser] = results;
    const winner = daemons.find((d) => d !== loser.child) as ChildProcess;
    expect(loser.success).toBe(false);
    expect(loser.message).toContain(`pid ${winner.pid}`);
    expect(winner.exitCode).toBeNull();
    expect(holder()).toBe(winner.pid);
  });
});

describe('a heartbeat write', () => {
  it('waits for a claim in progress and leaves the new owner in place', async () => {
    // Holds the lock's guard, then writes itself as the owner before letting go.
    const claimer = run(
      'claimer',
      `
      import { writeFileSync } from 'node:fs';
      import { withFileLockSync } from '${src('knowledge/document-lock.ts')}';
      withFileLockSync(${JSON.stringify(join(cwd, '.monomind', 'serve-heartbeat.lock'))}, () => {
        process.send('holding');
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
        writeFileSync(${JSON.stringify(heartbeatPath())},
          JSON.stringify({ pid: process.pid, updatedAt: new Date().toISOString() }));
      });
      setInterval(() => {}, 1000);
    `,
    );
    await message(claimer);
    expect(new OrgDaemon(cwd, { crossProcess: false }).writeHeartbeat()).toBe(claimer.pid);
    expect(holder()).toBe(claimer.pid);
  });
});
