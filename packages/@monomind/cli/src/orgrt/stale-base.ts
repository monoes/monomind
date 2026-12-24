// packages/@monomind/cli/src/orgrt/stale-base.ts
// Stale-base drift detection for org runs: fetches the upstream remote (bounded,
// best-effort) and checks how many commits HEAD is behind @{upstream}.
import { execFileSync } from 'node:child_process';
import { isOffline } from '../utils/offline.mjs';

export interface StaleBaseResult {
  behind: number;
  threshold: number;
  upstream: string;
  fetched: boolean;
}

const GIT_TIMEOUT_MS = 10_000;

/** Checks whether `root` is more than `threshold` commits behind its upstream
 *  tracking branch, fetching the upstream remote first so stale local
 *  remote-tracking refs do not mask upstream movement. Returns null when
 *  disabled, within threshold, or not in a git repo with an upstream. */
export function checkStaleBase(root: string, threshold: number): StaleBaseResult | null {
  if (!threshold || threshold <= 0) return null;
  let upstream: string;
  try {
    upstream = execFileSync(
      'git',
      ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'],
      { cwd: root, encoding: 'utf8', timeout: GIT_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'ignore'] },
    ).trim();
  } catch {
    return null;
  }
  if (!upstream) return null;

  let fetched = false;
  const slash = upstream.indexOf('/');
  const remote = slash > 0 ? upstream.slice(0, slash) : '';
  if (remote && !isOffline({ cwd: root })) {
    try {
      execFileSync('git', ['fetch', '--quiet', remote], {
        cwd: root,
        timeout: GIT_TIMEOUT_MS,
        stdio: 'ignore',
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      });
      fetched = true;
    } catch {
      /* offline or unreachable remote — fall back to local tracking ref */
    }
  }

  try {
    const behind = execFileSync('git', ['rev-list', '--count', 'HEAD..@{upstream}'], {
      cwd: root,
      encoding: 'utf8',
      timeout: GIT_TIMEOUT_MS,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const count = Number.parseInt(behind, 10);
    if (!Number.isNaN(count) && count > threshold) {
      return { behind: count, threshold, upstream, fetched };
    }
  } catch {
    /* rev-list unavailable */
  }
  return null;
}
