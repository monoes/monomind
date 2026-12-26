/**
 * Doctor — system/environment health checks
 * Node, npm, git, disk, TypeScript, Claude CLI, version freshness
 */

import { exec, execSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { type ClaudeCodeInfo, claudeCodeInfo } from '../orgrt/claude-sdk.js';
import { output } from '../output.js';
import { getConsentState } from '../services/crash-reporter.js';
import {
  readUsageCounters,
  type UsageOptions,
  usageCountersEnabled,
  usageCountersPath,
} from '../services/usage-counters.js';
import { isOffline } from '../utils/offline.mjs';
import { describeStaleRuntime, staleRuntime } from '../utils/stale-runtimes.js';

export const MAX_DOCTOR_PKG_BYTES = 1024 * 1024; // 1 MB
export const MAX_DOCTOR_CONFIG_BYTES = 10 * 1024 * 1024; // 10 MB
export const MAX_DOCTOR_GITIGNORE_BYTES = 512 * 1024; // 512 KB
export const MAX_DOCTOR_PID_BYTES = 64; // 64 bytes
export const MAX_DOCTOR_HELPER_BYTES = 2 * 1024 * 1024; // 2 MB
export const MAX_DOCTOR_BUILD_LOG_SCAN_BYTES = 64 * 1024; // 64 KB

const execAsync = promisify(exec);

export interface HealthCheck {
  name: string;
  claude_code?: ClaudeCodeInfo;
  status: 'pass' | 'warn' | 'fail' | 'info' | 'skipped';
  message: string;
  /** Why a `skipped` check did not run (doctor-mode.ts). */
  skippedReason?: 'read-only' | 'offline';
  fix?: string;
  /**
   * How `fix` is applied, when it differs by result rather than by component
   * (see FIX_APPLY in doctor-json.ts); `doctor --json`'s `fix_safety`.
   */
  fixSafety?: 'auto' | 'confirm' | 'manual';
  /** A warning that a new install cannot explain: never relabelled as expected. */
  keepOnFreshInstall?: boolean;
}

export async function runCommand(
  command: string,
  timeoutMs = 5000,
  env: NodeJS.ProcessEnv = {},
  cwd?: string,
): Promise<string> {
  const { stdout } = await execAsync(command, {
    cwd,
    encoding: 'utf8' as BufferEncoding,
    timeout: timeoutMs,
    shell: process.platform === 'win32' ? 'cmd.exe' : '/bin/sh',
    env: { ...process.env, ...env },
    windowsHide: true,
  });
  return (stdout as string).trim();
}

/**
 * Runs npm with a throwaway cache (doctor --read-only, issue #335): every npm
 * command writes into its cache dir — `npm view` cache entries, a debug log
 * even for `npm root -g`, an update-notifier stamp — which is ~/.npm otherwise.
 */
export async function withThrowawayNpmCache<T>(
  fn: (env: NodeJS.ProcessEnv) => Promise<T>,
): Promise<T> {
  const cache = mkdtempSync(join(tmpdir(), 'monomind-doctor-npm-'));
  try {
    return await fn({ npm_config_cache: cache, npm_config_update_notifier: 'false' });
  } finally {
    rmSync(cache, { recursive: true, force: true });
  }
}

export async function checkNodeVersion(version: string = process.version): Promise<HealthCheck> {
  // i-090: the floor is 22.22.0, not just major 22 — a `major >= requiredMajor`
  // compare would wrongly pass 22.0.0–22.21.x, which is the exact defect this
  // check existed to report elsewhere in the fleet (P0-class: doctor said
  // "pass" while `npm install` under engine-strict=true refused the package).
  const requiredMajor = 22;
  const requiredMinor = 22;
  const requiredMajorMinor = `${requiredMajor}.${requiredMinor}`;
  const requiredLabel = `${requiredMajorMinor}.0`;
  const [major, minor] = version
    .replace(/^v/, '')
    .split('.')
    .map((n) => parseInt(n, 10));
  const meetsFloor = major > requiredMajor || (major === requiredMajor && minor >= requiredMinor);
  if (meetsFloor) {
    return {
      name: 'Node.js Version',
      status: 'pass',
      message: `${version} (>= ${requiredLabel} required)`,
    };
  } else if (major >= 18) {
    return {
      name: 'Node.js Version',
      status: 'warn',
      message: `${version} (>= ${requiredLabel} required)`,
      fix: `nvm install ${requiredMajorMinor} && nvm use ${requiredMajorMinor}`,
    };
  }
  return {
    name: 'Node.js Version',
    status: 'fail',
    message: `${version} (>= ${requiredLabel} required)`,
    fix: `nvm install ${requiredMajorMinor} && nvm use ${requiredMajorMinor}`,
  };
}

export async function checkNpmVersion(): Promise<HealthCheck> {
  try {
    const version = await runCommand('npm --version');
    const major = parseInt(version.split('.')[0], 10);
    if (major >= 9) return { name: 'npm Version', status: 'pass', message: `v${version}` };
    return {
      name: 'npm Version',
      status: 'warn',
      message: `v${version} (>= 9 recommended)`,
      fix: 'npm install -g npm@latest',
    };
  } catch (err) {
    // Don't collapse every failure mode (timeout, non-zero exit, spawn error,
    // genuine absence) into the same "npm not found" message — it's actively
    // misleading when npm is actually present, and gives no signal for the
    // next occurrence to diagnose from (#131).
    const e = err as NodeJS.ErrnoException & { killed?: boolean; signal?: string | null };
    if (e?.killed || e?.signal) {
      return {
        name: 'npm Version',
        status: 'fail',
        message: 'npm --version timed out',
        fix: 'Re-run `monomind doctor` — if this persists, check for a slow/misconfigured npm config or proxy',
      };
    }
    if (e?.code === 'ENOENT') {
      return {
        name: 'npm Version',
        status: 'fail',
        message: 'npm not found',
        fix: 'Install Node.js from https://nodejs.org',
      };
    }
    const detail = e instanceof Error ? e.message : String(e);
    return {
      name: 'npm Version',
      status: 'fail',
      message: `npm check failed (${detail})`,
      fix: 'Run `npm --version` manually to see the underlying error',
    };
  }
}

export async function checkGit(): Promise<HealthCheck> {
  try {
    const version = await runCommand('git --version');
    return { name: 'Git', status: 'pass', message: version.replace('git version ', 'v') };
  } catch {
    return {
      name: 'Git',
      status: 'warn',
      message: 'Not installed',
      fix: 'Install git from https://git-scm.com',
    };
  }
}

export async function checkGitRepo(cwd: string = process.cwd()): Promise<HealthCheck> {
  try {
    await runCommand('git rev-parse --git-dir', 5000, {}, cwd);
    return { name: 'Git Repository', status: 'pass', message: 'In a git repository' };
  } catch {
    return {
      name: 'Git Repository',
      status: 'warn',
      message: 'Not a git repository',
      fix: 'git init',
    };
  }
}

export async function checkDiskSpace(): Promise<HealthCheck> {
  try {
    if (process.platform === 'win32')
      return { name: 'Disk Space', status: 'pass', message: 'Check skipped on Windows' };
    const output_str = await runCommand('df -Ph . | tail -1');
    const parts = output_str.split(/\s+/);
    const available = parts[3];
    const usePercent = parseInt(parts[4]?.replace('%', '') || '0', 10);
    if (Number.isNaN(usePercent))
      return {
        name: 'Disk Space',
        status: 'warn',
        message: `${available || 'unknown'} available (unable to parse usage)`,
      };
    if (usePercent > 90)
      return {
        name: 'Disk Space',
        status: 'fail',
        message: `${available} available (${usePercent}% used)`,
        fix: 'Free up disk space',
      };
    if (usePercent > 80)
      return {
        name: 'Disk Space',
        status: 'warn',
        message: `${available} available (${usePercent}% used)`,
      };
    return { name: 'Disk Space', status: 'pass', message: `${available} available` };
  } catch {
    return { name: 'Disk Space', status: 'warn', message: 'Unable to check' };
  }
}

export async function checkBuildTools(cwd: string = process.cwd()): Promise<HealthCheck> {
  // Only meaningful for Node/TS projects — a Go, Python, or Rust repo has no
  // reason to install TypeScript, and warning about it there is just noise.
  if (!existsSync(join(cwd, 'package.json'))) {
    return {
      name: 'TypeScript',
      status: 'pass',
      message: 'N/A — no package.json (not a Node.js project)',
    };
  }
  // Resolved from node_modules, not `npx tsc --version`: without a local
  // TypeScript, npx downloads the unrelated `tsc` package from the registry
  // (issue #335 — doctor must not use the network or write npm's cache).
  try {
    const pkgPath = createRequire(join(cwd, 'package.json')).resolve('typescript/package.json');
    const { version } = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: string };
    if (!version) throw new Error('no version');
    return { name: 'TypeScript', status: 'pass', message: `v${version}` };
  } catch {
    if (!existsSync(join(cwd, 'tsconfig.json'))) {
      return {
        name: 'TypeScript',
        status: 'info',
        message: 'Not installed (no tsconfig.json)',
      };
    }
    return {
      name: 'TypeScript',
      status: 'warn',
      message: 'Not installed locally',
      fix: 'npm install -D typescript',
    };
  }
}

export async function checkVersionFreshness(
  opts: { readOnly?: boolean } = {},
): Promise<HealthCheck> {
  if (isOffline()) {
    return {
      name: 'Version Freshness',
      status: 'skipped',
      skippedReason: 'offline',
      message: 'Skipped (offline mode): asks the npm registry',
    };
  }
  try {
    let currentVersion = '0.0.0';
    try {
      const thisFile = fileURLToPath(import.meta.url);
      let dir = dirname(thisFile);
      for (;;) {
        const candidate = join(dir, 'package.json');
        try {
          if (existsSync(candidate) && statSync(candidate).size <= MAX_DOCTOR_PKG_BYTES) {
            const pkg = JSON.parse(readFileSync(candidate, 'utf8'));
            if (
              pkg.version &&
              typeof pkg.name === 'string' &&
              (pkg.name === '@monomind/cli' ||
                pkg.name === 'monomind' ||
                pkg.name === '@monoes/monomindcli')
            ) {
              currentVersion = pkg.version;
              break;
            }
          }
        } catch {
          /* keep walking */
        }
        const parent = dirname(dir);
        if (parent === dir) break;
        dir = parent;
      }
    } catch {
      currentVersion = '0.0.0';
    }

    const isNpx =
      process.argv[1]?.includes('_npx') ||
      process.env.npm_execpath?.includes('npx') ||
      process.cwd().includes('_npx');

    let latestVersion = currentVersion;
    try {
      const view = (env?: NodeJS.ProcessEnv) => runCommand('npm view monomind version', 5000, env);
      latestVersion = (await (opts.readOnly ? withThrowawayNpmCache(view) : view())).trim();
    } catch {
      return {
        name: 'Version Freshness',
        status: 'warn',
        message: `v${currentVersion} (cannot check registry)`,
      };
    }

    const parseVer = (v: string) => {
      const m = v.match(/^(\d+)\.(\d+)\.(\d+)(?:-[a-zA-Z]+\.(\d+))?/);
      if (!m) return { major: 0, minor: 0, patch: 0, pre: 0 };
      return { major: +m[1], minor: +m[2], patch: +m[3], pre: +(m[4] ?? 0) };
    };
    const cur = parseVer(currentVersion);
    const lat = parseVer(latestVersion);
    const outdated =
      lat.major > cur.major ||
      (lat.major === cur.major && lat.minor > cur.minor) ||
      (lat.major === cur.major && lat.minor === cur.minor && lat.patch > cur.patch) ||
      (lat.major === cur.major &&
        lat.minor === cur.minor &&
        lat.patch === cur.patch &&
        lat.pre > cur.pre);

    if (outdated) {
      return {
        name: 'Version Freshness',
        status: 'warn',
        message: `v${currentVersion} (latest: v${latestVersion})${isNpx ? ' [npx cache stale]' : ''}`,
        fix: isNpx
          ? 'rm -rf ~/.npm/_npx/* && npx -y monomind@latest doctor'
          : 'npm update -g monomind',
      };
    }
    return {
      name: 'Version Freshness',
      status: 'pass',
      message: `v${currentVersion} (up to date)`,
    };
  } catch {
    return {
      name: 'Version Freshness',
      status: 'warn',
      message: 'Unable to check version freshness',
    };
  }
}

export async function checkClaudeCode(): Promise<HealthCheck> {
  try {
    const version = await runCommand('claude --version');
    const m = version.match(/v?(\d+\.\d+\.\d+)/);
    return { name: 'Claude Code CLI', status: 'pass', message: m ? `v${m[1]}` : version };
  } catch {
    // The native installer puts claude in ~/.local/bin (often off PATH in a
    // non-login shell); older installs used ~/.claude/local (#420).
    const local = [
      join(homedir(), '.local', 'bin', 'claude'),
      join(homedir(), '.claude', 'local', 'claude'),
    ].find((p) => existsSync(p));
    if (local) {
      return {
        name: 'Claude Code CLI',
        status: 'pass',
        message: `installed at ${local} (not on PATH)`,
      };
    }
    return {
      name: 'Claude Code CLI',
      status: 'warn',
      message: 'Not installed',
      fix: 'npm install -g @anthropic-ai/claude-code',
    };
  }
}

/**
 * i-055-cli: crash reporting had no in-product surfacing at all, and its
 * opt-out command (`monomind crash-reporting disable`) is undiscoverable
 * without this — `doctor` must state the current state and the exact
 * command to change it. Registered in doctor.ts's alwaysOnChecks and
 * componentMap (deferred until i-066 released that registry — see
 * i-055-doctor-followup).
 */
export async function checkCrashReporting(): Promise<HealthCheck> {
  const state = getConsentState();
  if (state === 'enabled') {
    return {
      name: 'Crash Reporting',
      status: 'pass',
      message:
        'enabled — crashes are filed as public GitHub issues on monoes/monomind. Change with: monomind crash-reporting disable',
    };
  }
  if (state === 'disabled') {
    return {
      name: 'Crash Reporting',
      status: 'pass',
      message:
        'disabled — crashes are neither filed nor saved. Change with: monomind crash-reporting enable',
    };
  }
  return {
    name: 'Crash Reporting',
    status: 'info',
    message:
      "unanswered — you'll be asked on your next interactive crash; until then, a non-interactive crash (CI, agents) never asks and only saves locally. Change with: monomind crash-reporting enable or monomind crash-reporting disable",
  };
}

/**
 * Opt-in local usage counters (surface-reduction stage 0): whether they are
 * on, how many names they hold and where. Reads only; never writes.
 */
export async function checkUsageCounters(opts: UsageOptions = {}): Promise<HealthCheck> {
  const env = opts.env ?? process.env;
  const file = usageCountersPath(env);
  if (!usageCountersEnabled({ ...opts, env })) {
    return {
      name: 'Usage Counters',
      status: 'info',
      message: `off — nothing is recorded. Opt in (local only, never sent) with MONOMIND_USAGE_COUNTERS=1 or monomind config set cli.usageCounters true`,
    };
  }
  const n = Object.keys(readUsageCounters(env).entries).length;
  return {
    name: 'Usage Counters',
    status: 'info',
    message: `on, ${n} ${n === 1 ? 'entry' : 'entries'} in ${file} (local only, never sent; delete the file to clear it)`,
  };
}

export async function installClaudeCode(): Promise<boolean> {
  try {
    output.writeln();
    output.writeln(output.bold('Installing Claude Code CLI...'));
    // npm's output goes to stderr: under `doctor --json` stdout is the JSON.
    execSync('npm install -g @anthropic-ai/claude-code', {
      encoding: 'utf8',
      stdio: ['inherit', process.stderr, process.stderr],
    });
    output.writeln(output.success('Claude Code CLI installed successfully!'));
    return true;
  } catch (error) {
    output.writeln(output.error('Failed to install Claude Code CLI'));
    if (error instanceof Error) output.writeln(output.dim(error.message));
    return false;
  }
}

export async function checkClaudeRuntime(): Promise<HealthCheck> {
  const info = await claudeCodeInfo();
  const stale = staleRuntime('@anthropic-ai/claude-agent-sdk');
  const message = `Using ${info.used} (${info.version})${info.skipped.length ? `; skipped ${info.skipped.map((s) => `${s.path}: ${s.reason}`).join('; ')}` : ''}`;
  return {
    name: 'Claude runtime',
    status: stale ? 'warn' : info.skipped.length ? 'info' : 'pass',
    claude_code: info,
    message: stale ? `${message}; ${describeStaleRuntime(stale)}` : message,
    ...(stale ? { fix: 'monomind deps install', fixSafety: 'confirm' as const } : {}),
  };
}
