/**
 * #880: the freshness check every index-reading tool appends runs git off the
 * event loop. With a git that takes a second per call, a query still waits for
 * the answer, but the server keeps serving timers meanwhile.
 */

import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { allMonographTools } from '../mcp-tools/monograph/index.js';
import type { MCPToolResult } from '../mcp-tools/types.js';

const GIT_DELAY_S = 1;
/** Half the target of #880, and a twentieth of what one synchronous slow git call would block. */
const MAX_STALL_MS = 500;

let dir: string;
let repo: string;
let shim: string;
let prevCwd: string | undefined;
let prevPath: string | undefined;

async function query() {
  const tool = allMonographTools.find((t) => t.name === 'monograph_query');
  const result = (await tool?.handler({ query: 'helper' }, undefined)) as MCPToolResult;
  return result.content.map((c) => (c as { text?: string }).text ?? '').join('\n');
}

beforeAll(async () => {
  prevCwd = process.env.MONOMIND_CWD;
  prevPath = process.env.PATH;
  dir = mkdtempSync(join(tmpdir(), 'mg-slow-git-'));
  repo = join(dir, 'repo');
  shim = join(dir, 'bin');
  mkdirSync(join(repo, 'src'), { recursive: true });
  mkdirSync(shim);
  writeFileSync(join(repo, '.gitignore'), '.monomind/\n');
  writeFileSync(join(repo, 'src/util.ts'), 'export function helper() {}\n');
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], {
      cwd: repo,
      stdio: 'ignore',
    });
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('commit', '-qm', 'one');
  const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  writeFileSync(join(shim, 'git'), `#!/bin/sh\nsleep ${GIT_DELAY_S}\nexec "${realGit}" "$@"\n`);
  chmodSync(join(shim, 'git'), 0o755);
  process.env.MONOMIND_CWD = repo;
  const { buildAsync } = await import('@monoes/monograph');
  await buildAsync(repo, { codeOnly: true, onProgress: () => {} });
  await query(); // modules loaded and the index found before git slows down
}, 120_000);

afterAll(() => {
  process.env.PATH = prevPath;
  if (prevCwd === undefined) delete process.env.MONOMIND_CWD;
  else process.env.MONOMIND_CWD = prevCwd;
  rmSync(dir, { recursive: true, force: true });
});

// reason: the slow-git shim is a POSIX shell script on PATH
describe.skipIf(process.platform === 'win32')('the freshness check with a slow git', () => {
  it('waits for git without blocking the event loop', async () => {
    process.env.PATH = `${shim}:${prevPath}`;
    let last = performance.now();
    let maxStallMs = 0;
    const timer = setInterval(() => {
      const now = performance.now();
      maxStallMs = Math.max(maxStallMs, now - last);
      last = now;
    }, 20);
    const started = performance.now();
    let out: string;
    try {
      out = await query();
    } finally {
      clearInterval(timer);
      process.env.PATH = prevPath;
    }

    expect(out).toContain('helper');
    expect(out).not.toContain('Index not fresh');
    // The calls of a round run together: one delay per round, not per call.
    const tookMs = performance.now() - started;
    expect(tookMs).toBeGreaterThan(GIT_DELAY_S * 1000);
    expect(tookMs).toBeLessThan(GIT_DELAY_S * 1000 * 3);
    expect(maxStallMs).toBeLessThan(MAX_STALL_MS);
  }, 60_000);
});
