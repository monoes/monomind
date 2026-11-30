/**
 * Source the graph should describe and does not — a grammar that failed to
 * load, a file that could not be read — leaves the index `partial`. Recovered
 * syntax errors and files over the size limit do not. Real builds.
 */
import { execFileSync } from 'node:child_process';
import { chmodSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildAsync } from '../../src/pipeline/orchestrator.js';
import { checkStaleness } from '../../src/staleness/git-staleness.js';
import { makeRepo, removeRepo, withDb, writeFiles } from '../integration/rebuild-fixture.js';

let repo: string;

const commitAll = () => {
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], {
      cwd: repo,
      stdio: 'ignore',
    });
  git('add', '-A');
  git('commit', '-qm', 'change');
};

const build = (options: { incremental?: boolean; maxFileSizeBytes?: number } = {}) =>
  buildAsync(repo, { onProgress: () => {}, ...options });

const report = () => withDb(repo, (db) => checkStaleness(db, repo));

beforeEach(() => {
  repo = makeRepo({
    '.gitignore': '.monomind/\n',
    'src/a.ts': 'export function a(): number { return 1; }\n',
  });
  commitAll();
});

afterEach(() => {
  vi.unstubAllEnvs();
  removeRepo(repo);
});

// Root reads a file whatever its mode.
describe.skipIf(process.getuid?.() === 0)('a source file that cannot be read', () => {
  it('makes the index partial and is named, while it stays unreadable', async () => {
    writeFiles(repo, { 'src/locked.ts': 'export const locked = 1;\n' });
    chmodSync(join(repo, 'src/locked.ts'), 0o000);

    await build();

    const partial = report();
    expect(partial).toMatchObject({ state: 'partial', missingSourceCount: 1 });
    expect(partial.missingSources[0]).toContain('src/locked.ts: unreadable');
    expect(partial.reason).toContain('src/locked.ts');
    expect(partial.mayBeIncomplete).toBe(true);
    // Rebuilding would record the same thing again (#912).
    expect(await build({ incremental: true })).toMatchObject({ status: 'skipped' });
  }, 60_000);

  it('is reported for a committed file too', async () => {
    chmodSync(join(repo, 'src/a.ts'), 0o000);

    await build();

    expect(report()).toMatchObject({ state: 'partial', missingSourceCount: 1 });
  }, 60_000);

  it('does not count a file no parser reads', async () => {
    writeFiles(repo, { 'assets/blob.bin': 'x' });
    chmodSync(join(repo, 'assets/blob.bin'), 0o000);

    await build();

    expect(report()).toMatchObject({ state: 'fresh', missingSourceCount: 0 });
  }, 60_000);
});

describe('a grammar that failed to load', () => {
  it('makes the index partial', async () => {
    writeFiles(repo, { 'src/job.py': 'def run():\n    return 1\n' });
    commitAll();
    // No grammar can be found, as with a broken or incomplete install.
    vi.stubEnv('MONOMIND_WASM_DIR', join(repo, 'no-grammars'));

    await build();

    const partial = report();
    expect(partial.state).toBe('partial');
    expect(partial.missingSources.join()).toMatch(/src\/job\.py: .*grammar load failed/);
  }, 60_000);

  it('is still found beyond the warnings the manifest lists', async () => {
    const broken = Array.from({ length: 25 }, (_, i) => [
      `src/a_broken${i}.ts`,
      'export function broken( {\n',
    ]);
    writeFiles(repo, Object.fromEntries(broken));
    writeFiles(repo, { 'src/z_locked.ts': 'export const z = 1;\n' });
    chmodSync(join(repo, 'src/z_locked.ts'), 0o000);

    await build();

    if (process.getuid?.() === 0) return;
    expect(report()).toMatchObject({ state: 'partial', missingSourceCount: 1 });
  }, 60_000);
});

describe('warnings that lose no file', () => {
  it('leave the index fresh', async () => {
    writeFiles(repo, {
      'src/broken.ts': 'export function broken( {\n',
      'src/huge.ts': `// ${'x'.repeat(400)}\n`,
    });
    commitAll();

    await build({ maxFileSizeBytes: 200 });

    expect(report()).toMatchObject({
      state: 'fresh',
      parserWarningCount: 2,
      missingSourceCount: 0,
      missingSources: [],
    });
  }, 60_000);
});
