// packages/@monoes/monobrowse/src/browser/org-leases-proc.ts
// Process identity and exact --user-data-dir argument inspection for org-leases.ts.
import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';

function windowsProcField(pid: number, expr: string): string | undefined {
  try {
    const out = execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `$p = Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}'; if ($p) { ${expr} }`,
      ],
      { encoding: 'utf8', timeout: 5000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] },
    ).trim();
    return out || undefined;
  } catch {
    return undefined;
  }
}

/** Kernel process start identity that changes when a PID is reused. */
export function processStartId(pid: number): string | undefined {
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    const start = fields[22 - 3];
    if (start) {
      let boot = '';
      try {
        boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
      } catch {
        /* start time alone still identifies the process within this boot */
      }
      return `linux:${boot}:${start}`;
    }
  } catch {
    /* non-Linux or process exited */
  }
  if (process.platform === 'win32') {
    const at = windowsProcField(
      pid,
      'if ($p.CreationDate) { $p.CreationDate.ToUniversalTime().ToString("o") }',
    );
    return at ? `win32:${at}` : undefined;
  }
  try {
    const out = execFileSync('ps', ['-p', String(pid), '-o', 'lstart='], {
      encoding: 'utf8',
      timeout: 1000,
      stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...process.env, LC_ALL: 'C', LANG: 'C', TZ: 'UTC' },
    }).trim();
    return out ? `ps:${out}` : undefined;
  } catch {
    return undefined;
  }
}

export function sameStartId(recorded: string, now: string): boolean | undefined {
  const kind = (id: string) => id.slice(0, id.indexOf(':') + 1);
  if (kind(recorded) !== kind(now)) return undefined;
  if (kind(recorded) !== 'linux:') return recorded === now;
  const split = (id: string) => {
    const rest = id.slice('linux:'.length);
    const at = rest.lastIndexOf(':');
    return { boot: rest.slice(0, at), start: rest.slice(at + 1) };
  };
  const a = split(recorded);
  const b = split(now);
  if (a.boot && b.boot && a.boot !== b.boot) return false;
  return a.start === b.start;
}

export type ProcArgs = { kind: 'argv'; args: string[] } | { kind: 'line'; line: string };

export function readProcessArgs(pid: number): ProcArgs | undefined {
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  try {
    const raw = readFileSync(`/proc/${pid}/cmdline`, 'utf8');
    if (raw) return { kind: 'argv', args: raw.split('\0').filter(Boolean) };
  } catch {
    /* non-Linux or gone */
  }
  if (process.platform === 'win32') {
    const line = windowsProcField(pid, '$p.CommandLine');
    return line ? { kind: 'line', line } : undefined;
  }
  try {
    const out = execFileSync('ps', ['-ww', '-p', String(pid), '-o', 'args='], {
      encoding: 'utf8',
      timeout: 1000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return out ? { kind: 'line', line: out } : undefined;
  } catch {
    return undefined;
  }
}

function isTokenBoundary(ch: string | undefined): boolean {
  return ch === undefined || /\s/.test(ch) || ch === '"' || ch === "'";
}

/** Exact `--user-data-dir=<dir>` match: `/a/b` never matches `/a/bc` or `/a/b/sub`. */
export function hasExactUserDataDirArg(procArgs: ProcArgs, userDataDir: string): boolean {
  if (!userDataDir) return false;
  const dirs = new Set<string>([userDataDir]);
  try {
    dirs.add(realpathSync(userDataDir));
  } catch {
    /* directory may already be gone */
  }
  if (procArgs.kind === 'argv') {
    for (const dir of dirs) {
      if (procArgs.args.includes(`--user-data-dir=${dir}`)) return true;
    }
    return false;
  }
  const line = procArgs.line;
  for (const dir of dirs) {
    for (const token of [`--user-data-dir=${dir}`, `--user-data-dir="${dir}"`]) {
      let from = 0;
      while (from <= line.length - token.length) {
        const idx = line.indexOf(token, from);
        if (idx === -1) break;
        const before = idx > 0 ? line[idx - 1] : undefined;
        const after = line[idx + token.length];
        if (isTokenBoundary(before) && isTokenBoundary(after)) return true;
        from = idx + 1;
      }
    }
  }
  return false;
}
