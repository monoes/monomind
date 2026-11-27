/**
 * A Claude Code started by a test asks the macOS keychain for the operator's
 * "Claude Code" and "Claude Code-credentials" items (`security
 * find-generic-password`), whatever HOME says. The test setup puts a
 * `security` of its own first on PATH, which finds nothing.
 */
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import workspace from '../../vitest.workspace.js';
import { KEYCHAIN_GUARD_DIR } from './keychain-guard.js';

const REPO = resolve(fileURLToPath(new URL('../..', import.meta.url)));

// reason: macOS and Linux; Claude Code does not run `security` on Windows.
describe.skipIf(process.platform === 'win32')('the test keychain guard', () => {
  it('is the `security` a process started by a test finds, and it finds no item', () => {
    // As the Claude Code under test does: by name, through a shell or not.
    const found = spawnSync('sh', ['-c', 'command -v security'], { encoding: 'utf8' });
    // Checked before anything runs `security`: without the guard that is the real one.
    expect(dirname(found.stdout.trim()).endsWith(KEYCHAIN_GUARD_DIR), found.stdout).toBe(true);
    for (const service of ['Claude Code', 'Claude Code-credentials']) {
      const args = ['find-generic-password', '-a', 'someone', '-w', '-s', service];
      const r = spawnSync('security', args, { encoding: 'utf8' });
      expect(r.status).toBe(44); // errSecItemNotFound, what `security` exits with
      expect(r.stdout).toBe('');
      expect(r.stderr).toContain('test keychain guard');
    }
  });
});

/** The directory of every project of `pnpm run test:all:run`. */
const projects = (workspace.test?.projects ?? []).map((p) => {
  const { extends: config } = p as { extends: string };
  return { dir: resolve(REPO, dirname(config)), config: resolve(REPO, config) };
});

const STARTS_PROCESSES = /from ['"](?:node:)?child_process['"]|import\(['"](?:node:)?child_process/;

function startsProcesses(dir: string): boolean {
  return ['src', '__tests__'].some((sub) => {
    let files: string[];
    try {
      files = readdirSync(join(dir, sub), { recursive: true, encoding: 'utf8' });
    } catch {
      return false;
    }
    return files.some(
      (f) =>
        /\.[cm]?[jt]s$/.test(f) && STARTS_PROCESSES.test(readFileSync(join(dir, sub, f), 'utf8')),
    );
  });
}

describe('every test project that starts processes', () => {
  it('runs the setup that installs the guard', () => {
    expect(projects.length).toBeGreaterThan(1);
    const unguarded = projects
      .filter((p) => !readFileSync(p.config, 'utf8').includes('isolated-home.global.ts'))
      // The root project's own directory is the repository: its tests are tests/.
      .filter((p) => p.dir === REPO || startsProcesses(p.dir))
      .map((p) => p.config);
    expect(unguarded).toEqual([]);
  });
});
