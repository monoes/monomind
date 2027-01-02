/**
 * Vitest globalSetup: run every monobrowse test worker against a throwaway
 * TMPDIR (#395).
 *
 * launchBrowser() sweeps stale `monomind-browser-*` / `monomind-browse-*`
 * profile dirs out of os.tmpdir() on every launch. The sweep only removes
 * dead, idle, unused dirs, but a test run must never touch the real /tmp at
 * all: other sessions' live Chrome profiles live there. Set in the main
 * process before any worker starts, so workers and the CLI processes tests
 * spawn inherit it.
 *
 * On teardown, also SIGKILL any detached browser process whose
 * `--user-data-dir=` lives under this run's throwaway TMPDIR so a test failure,
 * timeout, or worker crash can never leave headless Chrome/Edge running.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';

/**
 * Find and SIGKILL every process whose command line contains a
 * `--user-data-dir=<dir>` (or `<realpath(dir)>`) flag rooted inside `dir`.
 * Only matches this test run's throwaway temp root, never user browsers.
 */
export function sweepTestBrowsers(dir: string): number[] {
  if (process.platform === 'win32') return [];
  const roots = new Set([dir]);
  try {
    roots.add(realpathSync(dir));
  } catch {
    /* dir may already be gone */
  }
  const prefixes = [...roots].flatMap((r) => [
    `--user-data-dir=${r}${sep}`,
    `--user-data-dir=${r}`,
  ]);

  let psOut = '';
  try {
    psOut = execFileSync('ps', ['-Aww', '-o', 'pid=,args='], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return [];
  }

  const killed: number[] = [];
  for (const line of psOut.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const sp = trimmed.search(/\s/);
    if (sp < 1) continue;
    const pid = Number.parseInt(trimmed.slice(0, sp), 10);
    if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) continue;
    const args = trimmed.slice(sp + 1);
    const matched = prefixes.some((prefix) => {
      const idx = args.indexOf(prefix);
      if (idx === -1) return false;
      const after = args[idx + prefix.length];
      return (
        prefix.endsWith(sep) ||
        after === undefined ||
        after === ' ' ||
        after === '\t' ||
        after === sep
      );
    });
    if (!matched) continue;
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      /* not a process group leader or already gone */
    }
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* already gone */
    }
    killed.push(pid);
  }
  return killed;
}

export default function setup(): () => void {
  const saved = process.env.TMPDIR;
  // Short on purpose: real-Chrome tests nest their own dirs under it, and
  // Chrome aborts at startup (SIGABRT) once the unix socket path it makes in
  // TMPDIR (…/org.chromium.Chromium.XXXXXX/SingletonSocket) passes ~107 bytes.
  const dir = mkdtempSync(join(tmpdir(), 'mb-'));
  process.env.TMPDIR = dir;
  return () => {
    sweepTestBrowsers(dir);
    if (saved === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = saved;
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  };
}
