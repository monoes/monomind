import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { checkStaleBase } from '../../src/orgrt/stale-base.js';

const temps: string[] = [];
afterEach(() => {
  while (temps.length) rmSync(temps.pop() as string, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    'git',
    [
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@example.invalid',
      '-c',
      'commit.gpgsign=false',
      ...args,
    ],
    { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  ).trim();
}

describe('Finding 5: stale_base_threshold fetches upstream and applies to all workspaces', () => {
  it('fetches new commits from origin before counting commits behind upstream', () => {
    const dir = mkdtempSync(join(tmpdir(), 'stale-base-'));
    temps.push(dir);
    const bare = join(dir, 'origin.git');
    const peer = join(dir, 'peer');
    const local = join(dir, 'local');
    mkdirSync(bare);
    git(bare, 'init', '--bare', '-q', '-b', 'main');

    git(dir, 'clone', '-q', bare, peer);
    git(peer, 'commit', '-q', '--allow-empty', '-m', 'c1');
    git(peer, 'push', '-q', '-u', 'origin', 'main');

    git(dir, 'clone', '-q', bare, local);

    // Peer pushes 3 new commits to origin WITHOUT local fetching them yet
    for (let i = 2; i <= 4; i++) {
      git(peer, 'commit', '-q', '--allow-empty', '-m', `c${i}`);
    }
    git(peer, 'push', '-q', 'origin', 'main');

    // Before checkStaleBase, local's remote-tracking ref still thinks it is 0 behind
    expect(git(local, 'rev-list', '--count', 'HEAD..@{upstream}')).toBe('0');

    // checkStaleBase fetches origin and detects 3 commits behind (threshold: 2)
    const res = checkStaleBase(local, 2);
    expect(res).toEqual({
      behind: 3,
      threshold: 2,
      upstream: 'origin/main',
      fetched: true,
    });
  });

  it('returns null when behind count is within threshold or threshold is 0', () => {
    const dir = mkdtempSync(join(tmpdir(), 'stale-base-ok-'));
    temps.push(dir);
    const bare = join(dir, 'origin.git');
    const local = join(dir, 'local');
    mkdirSync(bare);
    git(bare, 'init', '--bare', '-q', '-b', 'main');
    git(dir, 'clone', '-q', bare, local);
    git(local, 'commit', '-q', '--allow-empty', '-m', 'c1');
    git(local, 'push', '-q', '-u', 'origin', 'main');

    expect(checkStaleBase(local, 1)).toBeNull();
    expect(checkStaleBase(local, 0)).toBeNull();
  });

  it('org-start.ts runs stale_base_threshold against daemon.root without skipping worktree/isolated workspaces', () => {
    const __dirname = dirname(fileURLToPath(import.meta.url));
    const src = readFileSync(join(__dirname, '../../src/orgrt/org-start.ts'), 'utf8');
    expect(src).not.toMatch(/staleThreshold\s*&&\s*staleThreshold\s*>\s*0\s*&&\s*cwd\s*===\s*daemon\.root/);
    expect(src).toMatch(/checkStaleBase\(daemon\.root,\s*staleThreshold\)/);
  });
});
