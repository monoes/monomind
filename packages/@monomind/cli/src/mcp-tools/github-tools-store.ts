/**
 * GitHub MCP Tools — local store and `gh`/`git` command helpers.
 * Extracted from github-tools.ts.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { monomindDir } from '../utils/setup-dir.mjs';
import { getProjectCwd } from './types.js';

// Storage paths
const GITHUB_DIR = 'github';
const GITHUB_FILE = 'store.json';

export interface RepoInfo {
  owner: string;
  name: string;
  branch: string;
  lastAnalyzed?: string;
  metrics?: {
    commits: number;
    branches: number;
    contributors: number;
    openIssues: number | null;
    openPRs: number | null;
  };
}

export interface GitHubStore {
  repos: Record<string, RepoInfo>;
  prs: Record<
    string,
    { id: string; number: number; title: string; status: string; branch: string; createdAt: string }
  >;
  issues: Record<
    string,
    { id: string; title: string; status: string; labels: string[]; createdAt: string }
  >;
  version: string;
}

function getGitHubDir(): string {
  return join(monomindDir(getProjectCwd()), GITHUB_DIR);
}

function getGitHubPath(): string {
  return join(getGitHubDir(), GITHUB_FILE);
}

function ensureGitHubDir(): void {
  const dir = getGitHubDir();
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
}

export function loadGitHubStore(): GitHubStore {
  try {
    const path = getGitHubPath();
    if (existsSync(path)) {
      return JSON.parse(readFileSync(path, 'utf-8'));
    }
  } catch (e) {
    if (process.env.DEBUG || process.env.MONOMIND_DEBUG)
      console.error('[github-tools] failed to parse store.json, using empty store:', e);
  }
  return { repos: {}, prs: {}, issues: {}, version: '3.0.0' };
}

export function saveGitHubStore(store: GitHubStore): void {
  ensureGitHubDir();
  const tmpPath = `${getGitHubPath()}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(store, null, 2), 'utf-8');
  renameSync(tmpPath, getGitHubPath());
}

/** Run a trusted static shell command (no user input), return stdout or null on failure */
export function run(cmd: string, cwd?: string): string | null {
  try {
    return execFileSync(cmd.split(' ')[0], cmd.split(' ').slice(1), {
      encoding: 'utf-8',
      timeout: 15000,
      cwd: cwd || getProjectCwd(),
      stdio: ['pipe', 'pipe', 'pipe'],
    }).trim();
  } catch {
    return null;
  }
}

/** Why a `gh` call did not do what was asked, and what to run about it. */
export interface GhFailure {
  ok: false;
  reason: string;
  fix: string;
  /** True when gh was killed mid-call, so GitHub may or may not have changed. */
  outcomeUnknown: boolean;
}
type GhResult = { ok: true; stdout: string } | GhFailure;

const INSTALL_FIX = 'Install the GitHub CLI (https://cli.github.com), then run `gh auth login`.';
const AUTH_ERROR = /gh auth login|not logged in|authentication|bad credentials|HTTP 401|GH_TOKEN/i;

/** The command line to show a person: quoted, with long values elided. */
function commandLine(args: string[]): string {
  const shown = args.map((a, i) => {
    if (args[i - 1] === '--body') return '"..."';
    return /^[\w./:=,@-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`;
  });
  return `gh ${shown.join(' ')}`;
}

/** Run `gh` with args as separate elements (no shell), keeping why it failed. */
export function gh(args: string[]): GhResult {
  try {
    const stdout = execFileSync('gh', args, {
      encoding: 'utf-8',
      timeout: 15000,
      cwd: getProjectCwd(),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    return { ok: true, stdout: String(stdout).trim() };
  } catch (err) {
    const e = err as { code?: string; stderr?: string | Buffer; message?: string };
    if (e.code === 'ENOENT') {
      return {
        ok: false,
        reason: 'the gh CLI is not installed',
        fix: INSTALL_FIX,
        outcomeUnknown: false,
      };
    }
    const reason = (e.stderr ? String(e.stderr).trim() : '') || e.message || 'gh command failed';
    const outcomeUnknown = e.code === 'ETIMEDOUT';
    const fix = AUTH_ERROR.test(reason)
      ? 'Run `gh auth login`, then retry.'
      : `Run it yourself to see the full error: ${commandLine(args)}`;
    return { ok: false, reason, fix, outcomeUnknown };
  }
}

/** A mutation that did not (or may not) happen. Nothing is recorded locally. */
export function notChanged(action: string, failure: GhFailure, check: string) {
  if (failure.outcomeUnknown) {
    return {
      success: false,
      changed: 'unknown',
      action,
      error: `gh did not finish, so GitHub may or may not have changed: ${failure.reason}`,
      fix: `Check before retrying: ${check}`,
    };
  }
  return {
    success: false,
    changed: false,
    action,
    error: `GitHub was not changed: ${failure.reason}`,
    fix: failure.fix,
  };
}

/** An argument rejected before gh ran. */
export function invalid(action: string, error: string) {
  return { success: false, changed: false, action, error, fix: 'Correct the input and retry.' };
}

/**
 * `--repo owner/name` for the repository the caller named; empty for the
 * project's own. Returns an error string rather than guessing the other half.
 */
export function repoArgs(input: Record<string, unknown>): string[] | string {
  const { owner, repo } = input;
  if (!owner && !repo) return [];
  const part = /^[A-Za-z0-9_.][A-Za-z0-9_.-]*$/;
  if (typeof owner !== 'string' || typeof repo !== 'string' || !part.test(owner + repo)) {
    return 'owner and repo must be given together, as plain GitHub names.';
  }
  return ['--repo', `${owner}/${repo}`];
}

/**
 * Validate that a MCP input value is a safe positive integer suitable for use
 * as a GitHub PR/issue number in CLI arguments.  Returns the integer value on
 * success, or null if the input is missing, non-finite, negative, zero, or
 * non-integer.  Using this guard before string-interpolating the value into a
 * command template prevents argument-injection attacks where an MCP client
 * sends a non-numeric string (e.g. "1 --label evil") that gets split into
 * extra CLI flags when `run()` tokenises the command on whitespace.
 */
export function safeGitHubNumber(raw: unknown): number | null {
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(n) || n <= 0 || n !== Math.floor(n)) return null;
  return n;
}
