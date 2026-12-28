/** `buildAsync` with `sync` re-reads only what changed. */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hasPendingGlobalPhases } from '../../src/pipeline/global-phases.js';
import { buildAsync } from '../../src/pipeline/orchestrator.js';
import { communitiesPhase } from '../../src/pipeline/phases/communities.js';
import { coverageEdgesPhase } from '../../src/pipeline/phases/coverage-edges.js';
import { testsEdgesPhase } from '../../src/pipeline/phases/tests-edges.js';
import { checkStaleness } from '../../src/staleness/git-staleness.js';
import { closeDb, openDb } from '../../src/storage/db.js';
import type { PipelineProgress } from '../../src/types.js';

let repo: string;
const git = (...args: string[]) =>
  execFileSync('git', ['-C', repo, '-c', 'user.email=t@t', '-c', 'user.name=t', ...args], {
    stdio: 'pipe',
  });

async function build(options: { force?: boolean; sync?: boolean } = {}) {
  const progress: PipelineProgress[] = [];
  const result = await buildAsync(repo, {
    sync: true,
    ...options,
    onProgress: (p) => progress.push(p),
  });
  return {
    result,
    synced: progress.some((p) => p.message?.startsWith('Incremental sync:')),
    scanned: progress.some((p) => p.phase === 'scan'),
    progress,
  };
}

function state() {
  const db = openDb(join(repo, '.monomind', 'monograph.db'));
  try {
    return {
      pending: hasPendingGlobalPhases(db),
      staleness: checkStaleness(db, repo).state,
    };
  } finally {
    closeDb(db);
  }
}

beforeEach(async () => {
  repo = mkdtempSync(join(tmpdir(), 'mg-build-syncs-'));
  writeFileSync(join(repo, '.gitignore'), '.monomind/\n');
  writeFileSync(join(repo, 'a.ts'), 'export function a() {\n  return 1;\n}\n');
  writeFileSync(join(repo, 'b.ts'), "import { a } from './a';\nexport const b = () => a();\n");
  git('init', '-q');
  git('add', '-A');
  git('commit', '-qm', 'base');
  await build();
});
afterEach(() => rmSync(repo, { recursive: true, force: true }));

describe('buildAsync on a changed project', () => {
  it('syncs an edit and runs the deferred phases at once', async () => {
    writeFileSync(join(repo, 'a.ts'), 'export function a() {\n  return 2;\n}\n');
    const { result, synced, scanned, progress } = await build();
    expect(result.status).toBe('built');
    expect({ synced, scanned }).toEqual({ synced: true, scanned: false });
    expect(progress.some((p) => p.phase === 'communities')).toBe(true);
    expect(state()).toEqual({ pending: false, staleness: 'fresh' });
  });

  it('rebuilds everything when no sync is asked for', async () => {
    writeFileSync(join(repo, 'a.ts'), 'export function a() {\n  return 2;\n}\n');
    const { synced, scanned } = await build({ sync: false });
    expect({ synced, scanned }).toEqual({ synced: false, scanned: true });
  });

  it('rebuilds everything when forced', async () => {
    writeFileSync(join(repo, 'a.ts'), 'export function a() {\n  return 2;\n}\n');
    const { synced, scanned } = await build({ force: true });
    expect({ synced, scanned }).toEqual({ synced: false, scanned: true });
  });

  it('rebuilds everything when a config file changes', async () => {
    writeFileSync(join(repo, 'tsconfig.json'), '{}\n');
    const { synced, scanned } = await build();
    expect({ synced, scanned }).toEqual({ synced: false, scanned: true });
  });

  it('records a commit that changed no file', async () => {
    git('commit', '-qm', 'empty', '--allow-empty');
    expect(state().staleness).not.toBe('fresh');
    const { scanned } = await build();
    expect(scanned).toBe(false);
    expect(state()).toEqual({ pending: false, staleness: 'fresh' });
    expect((await build()).result).toMatchObject({ status: 'skipped', reason: 'fresh' });
  });

  it('runs testsEdgesPhase and coverageEdgesPhase once when global phases follow sync', async () => {
    writeFileSync(join(repo, 'a.ts'), 'export function a() {\n  return 3;\n}\n');
    const testsSpy = vi.spyOn(testsEdgesPhase, 'execute');
    const covSpy = vi.spyOn(coverageEdgesPhase, 'execute');
    try {
      const { result, synced } = await build();
      expect(result.status).toBe('built');
      expect(synced).toBe(true);
      expect(testsSpy).toHaveBeenCalledTimes(1);
      expect(covSpy).toHaveBeenCalledTimes(1);
    } finally {
      testsSpy.mockRestore();
      covSpy.mockRestore();
    }
  });

  it('restores TESTS edges if a global phase throws after test phases were skipped in sync', async () => {
    writeFileSync(
      join(repo, 'a.test.ts'),
      "import { a } from './a';\nexport function testA() { return a(); }\n",
    );
    await build();

    const countTests = () => {
      const db = openDb(join(repo, '.monomind', 'monograph.db'));
      try {
        return (
          db.prepare("SELECT COUNT(*) AS n FROM edges WHERE relation = 'TESTS'").get() as {
            n: number;
          }
        ).n;
      } finally {
        closeDb(db);
      }
    };
    const beforeEdges = countTests();
    expect(beforeEdges).toBeGreaterThanOrEqual(2);

    writeFileSync(join(repo, 'a.ts'), 'export function a() {\n  return 4;\n}\n');
    const spy = vi.spyOn(communitiesPhase, 'execute').mockRejectedValueOnce(new Error('boom'));
    try {
      await expect(build()).rejects.toThrow('boom');
    } finally {
      spy.mockRestore();
    }
    expect(countTests()).toBe(beforeEdges);
  });
});
