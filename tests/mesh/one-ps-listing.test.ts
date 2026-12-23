/**
 * Where there is no /proc (macOS), the mesh hooks read the process table with
 * `ps`: one listing for the whole ancestor walk, not a `ps` per step.
 */

import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { meshCall } from '../../packages/@monomind/cli/src/mesh/client.js';
import { MeshHub } from '../../packages/@monomind/cli/src/mesh/hub.js';

const HELPERS = join(__dirname, '../../.claude/helpers');
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

/** Hides /proc and answers `ps` from FAKE_PS_TABLE, or fails as where there is none. */
const PRELOAD = `
const fs = require('fs'), cp = require('child_process');
const read = fs.readFileSync;
fs.readFileSync = function (p) {
  if (String(p).startsWith('/proc/')) throw new Error('no /proc');
  return read.apply(this, arguments);
};
cp.execFileSync = function (cmd, args) {
  fs.appendFileSync(process.env.FAKE_PS_LOG, args.join(' ') + '\\n');
  if (!process.env.FAKE_PS_TABLE) throw new Error('ps: not found');
  const rows = JSON.parse(process.env.FAKE_PS_TABLE);
  if (args.includes('-A')) {
    const full = args.join(' ').includes('args');
    return rows.map(([pid, ppid, line]) => ' ' + pid + '  ' + ppid + (full ? ' ' + line : '')).join('\\n') + '\\n';
  }
  const row = rows.find(([pid]) => String(pid) === args[args.length - 1]);
  if (!row) throw new Error('no such process');
  return args.includes('args=') ? row[2] + '\\n' : ' ' + row[1] + '\\n';
};
`;

/** This test is the hook's parent: a shell under npx under the host. */
const TABLE = JSON.stringify([
  [process.pid, 999001, '/bin/sh -c mesh-hook'],
  [999001, 999002, 'npm exec monomind'],
  [999002, 1, '/usr/local/bin/claude --resume'],
]);

function scratch() {
  const dir = mkdtempSync(join(tmpdir(), 'mesh-ps-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'fake-ps.cjs'), PRELOAD);
  return dir;
}

function runHook(hook: string, dir: string, table: string, input = '') {
  const log = join(dir, 'ps.log');
  const env = { ...process.env, MONOMIND_MESH_DIR: dir, FAKE_PS_LOG: log, FAKE_PS_TABLE: table };
  return new Promise<{ stdout: string; calls: string[] }>((resolve) => {
    const child = execFile(
      process.execPath,
      ['--require', join(dir, 'fake-ps.cjs'), join(HELPERS, hook)],
      { env },
      (_err, stdout) =>
        resolve({
          stdout,
          calls: existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [],
        }),
    );
    child.stdin?.end(input);
  });
}

describe('the mesh hooks without /proc', () => {
  it('mesh-inbox finds a distant ancestor from one listing', async () => {
    const dir = scratch();
    const hub = await MeshHub.start({ dir, host: 'h', isAlive: () => true });
    cleanups.push(() => hub.stop());
    const me = await meshCall(
      {
        op: 'hello',
        id: 'h1',
        tier: 'session',
        runtime: 'claude-code',
        pid: 4242,
        project: 'p1',
        projectPath: '/w/p1',
        sessionId: 's1',
        alias: 'alpha',
      },
      { dir },
    );
    mkdirSync(join(dir, 'sessions'), { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, 'sessions', '999002.json'), JSON.stringify(me));

    const { stdout, calls } = await runHook('mesh-inbox.cjs', dir, TABLE);

    expect(stdout).toContain('This session is "');
    expect(calls).toHaveLength(1);
  });

  it('mesh-title names the host past the wrappers from one listing', async () => {
    const dir = scratch();
    const { stdout, calls } = await runHook('mesh-title.cjs', dir, TABLE, '{"cwd":"/w/p1"}');

    expect(stdout).toContain('sessionTitle');
    expect(existsSync(join(dir, 'sessions', '999002.name'))).toBe(true);
    expect(calls).toHaveLength(1);
  });

  it('mesh-title still titles the session where there is no ps', async () => {
    const dir = scratch();
    const { stdout } = await runHook('mesh-title.cjs', dir, '', '{"cwd":"/w/p1"}');

    expect(stdout).toContain('sessionTitle');
    expect(existsSync(join(dir, 'sessions', `${process.pid}.name`))).toBe(true);
  });
});
