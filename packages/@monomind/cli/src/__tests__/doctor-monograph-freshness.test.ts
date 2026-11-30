/**
 * `doctor`'s graph freshness is the check the monograph tools report: it used to
 * count commits since the database's modification time, and said FRESH over an
 * uncommitted symbol the graph did not hold. Real repository and builds.
 */

import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { checkMonographFreshness } from '../commands/doctor-monograph-checks.js';

let repo: string;
let originalCwd: string;

const git = (...args: string[]) =>
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], {
    cwd: repo,
    stdio: 'ignore',
  });

const build = async () => {
  const { buildAsync } = await import('@monoes/monograph');
  await buildAsync(repo, { codeOnly: true, onProgress: () => {} });
};

beforeAll(async () => {
  originalCwd = process.cwd();
  repo = mkdtempSync(join(tmpdir(), 'doctor-graph-'));
  writeFileSync(join(repo, '.gitignore'), '.monomind/\n');
  writeFileSync(join(repo, 'a.ts'), 'export function a() {}\n');
  git('init', '-q');
  git('add', '-A');
  git('commit', '-qm', 'init');
  await build();
  process.chdir(repo);
}, 120_000);

afterAll(() => {
  process.chdir(originalCwd);
  rmSync(repo, { recursive: true, force: true });
});

describe('checkMonographFreshness on a built graph', () => {
  it('passes while the graph holds the working tree', async () => {
    const result = await checkMonographFreshness();
    expect(result).toMatchObject({ status: 'pass' });
    expect(result.message).toContain('FRESH — built');
  });

  it('warns about files the graph does not hold, until it is rebuilt', async () => {
    writeFileSync(join(repo, 'new.ts'), 'export function added() {}\n');

    const dirty = await checkMonographFreshness();
    expect(dirty).toMatchObject({ status: 'warn', fix: 'mcp__monomind__monograph_build' });
    expect(dirty.message).toContain('1 path(s) changed since the build');
    expect(dirty.message).toContain('new.ts');

    await build();
    expect(await checkMonographFreshness()).toMatchObject({ status: 'pass' });
  }, 60_000);

  // reason: root reads a file whatever its mode, so none can be made unreadable.
  it.skipIf(process.getuid?.() === 0)(
    'warns about source it could not read',
    async () => {
      const locked = join(repo, 'locked.ts');
      writeFileSync(locked, 'export function locked() {}\n');
      chmodSync(locked, 0o000);
      try {
        await build();
        const result = await checkMonographFreshness();
        expect(result.status).toBe('warn');
        expect(result.message).toMatch(/^PARTIAL — 1 source file\(s\) not indexed .*locked\.ts/);
      } finally {
        rmSync(locked, { force: true });
        await build();
      }
    },
    60_000,
  );

  it('counts the commits since the indexed revision', async () => {
    git('add', '-A');
    git('commit', '-qm', 'new');

    const behind = await checkMonographFreshness();
    expect(behind.status).toBe('warn');
    expect(behind.message).toMatch(/^1 commit\(s\) behind — built/);
  });
});
