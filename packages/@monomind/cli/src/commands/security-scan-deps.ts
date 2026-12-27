/**
 * Dependency auditing for `security scan` — picks the package manager from
 * the nearest governing lockfile (the target directory itself, or an ancestor
 * workspace root whose workspace globs include the target), parses npm and
 * pnpm audit JSON before inspecting stderr/exit codes, treats zero-dependency
 * packages as complete, and surfaces every unaudited case as a coverage gap.
 */

import { execSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { output } from '../output.js';
import {
  readJsonObject,
  readPkgWorkspacePatterns,
  readPnpmWorkspace,
  workspaceIncludesTarget,
} from './security-scan-workspace.js';

export type DependencyTool = 'pnpm' | 'npm' | 'yarn' | 'bun';

export interface DependencyFinding {
  severity: string;
  type: string;
  location: string;
  description: string;
  rawSeverity: 'critical' | 'high' | 'medium' | 'low';
}

export interface DependencyCounts {
  critical: number;
  high: number;
  medium: number;
  low: number;
}

export interface DependencyAuditResult {
  tool: DependencyTool;
  lockDir: string;
  gap?: string;
  counts: DependencyCounts;
}

const DEP_FIELDS = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
] as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function zeroCounts(): DependencyCounts {
  return { critical: 0, high: 0, medium: 0, low: 0 };
}

function formatSeverity(raw: string): {
  label: string;
  rawSeverity: 'critical' | 'high' | 'medium' | 'low';
} {
  const sev = raw.toLowerCase();
  if (sev === 'critical') return { label: output.error('CRITICAL'), rawSeverity: 'critical' };
  if (sev === 'high') return { label: output.warning('HIGH'), rawSeverity: 'high' };
  if (sev === 'moderate' || sev === 'medium') {
    return { label: output.warning('MEDIUM'), rawSeverity: 'medium' };
  }
  return { label: output.info('LOW'), rawSeverity: 'low' };
}

function extractErrorReason(errObj: unknown, fallback: string): string {
  if (typeof errObj === 'string' && errObj.trim()) return errObj.trim();
  if (isPlainObject(errObj)) {
    const code = typeof errObj.code === 'string' ? errObj.code.trim() : '';
    const detail =
      typeof errObj.summary === 'string' && errObj.summary.trim()
        ? errObj.summary.trim()
        : typeof errObj.message === 'string' && errObj.message.trim()
          ? errObj.message.trim()
          : '';
    const combined = [code, detail].filter(Boolean).join(': ');
    if (combined) return combined;
  }
  return fallback;
}

function firstLine(text: string): string {
  return (
    text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean) ?? ''
  );
}

function hasDeclaredDependencies(pkg: Record<string, unknown>): boolean {
  for (const field of DEP_FIELDS) {
    const map = pkg[field];
    if (isPlainObject(map) && Object.keys(map).length > 0) return true;
  }
  for (const f of ['bundleDependencies', 'bundledDependencies']) {
    if (Array.isArray(pkg[f]) && (pkg[f] as unknown[]).length > 0) return true;
  }
  return false;
}

function findLockfileTool(dir: string): DependencyTool | null {
  if (existsSync(join(dir, 'pnpm-lock.yaml'))) return 'pnpm';
  if (existsSync(join(dir, 'package-lock.json')) || existsSync(join(dir, 'npm-shrinkwrap.json'))) {
    return 'npm';
  }
  if (existsSync(join(dir, 'yarn.lock'))) return 'yarn';
  if (existsSync(join(dir, 'bun.lock')) || existsSync(join(dir, 'bun.lockb'))) return 'bun';
  return null;
}

export function detectDependencyTool(targetDir: string): {
  tool: DependencyTool;
  lockDir: string;
  hasLockfile: boolean;
  workspaceError?: string;
} {
  let start = resolve(targetDir);
  try {
    if (statSync(start).isFile()) start = dirname(start);
  } catch {
    /* leave as resolved path */
  }

  const startWs = readPnpmWorkspace(start);
  if (startWs.status === 'error') {
    return { tool: 'pnpm', lockDir: start, hasLockfile: false, workspaceError: startWs.reason };
  }

  const direct = findLockfileTool(start);
  if (direct) return { tool: direct, lockDir: start, hasLockfile: true };

  let dir = start;
  while (!existsSync(join(dir, '.git'))) {
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
    const parentWs = readPnpmWorkspace(dir);
    if (parentWs.status === 'error') {
      return { tool: 'pnpm', lockDir: dir, hasLockfile: false, workspaceError: parentWs.reason };
    }
    const parentTool = findLockfileTool(dir);
    if (parentTool) {
      const check = workspaceIncludesTarget(dir, start, parentTool);
      if (check.error) {
        return { tool: parentTool, lockDir: dir, hasLockfile: false, workspaceError: check.error };
      }
      if (check.included) {
        return { tool: parentTool, lockDir: dir, hasLockfile: true };
      }
      break;
    }
  }

  return {
    tool: startWs.status === 'ok' ? 'pnpm' : 'npm',
    lockDir: start,
    hasLockfile: false,
  };
}

function pushFinding(
  findings: DependencyFinding[],
  counts: DependencyCounts,
  pkgName: string,
  title: string,
  rawSev: string,
): void {
  const { label, rawSeverity } = formatSeverity(rawSev);
  counts[rawSeverity]++;
  findings.push({
    severity: label,
    type: 'Dependency CVE',
    location: `package.json:${pkgName}`,
    description: title.substring(0, 35),
    rawSeverity,
  });
}

export function auditDependencies(
  targetDir: string,
  findings: DependencyFinding[],
): DependencyAuditResult | null {
  const resolvedTarget = resolve(targetDir);
  const ws = readPnpmWorkspace(resolvedTarget);
  const pkgPath = join(resolvedTarget, 'package.json');
  const hasPkg = existsSync(pkgPath);
  if (!hasPkg && ws.status === 'absent') return null;

  const counts = zeroCounts();
  if (ws.status === 'error') {
    return {
      tool: 'pnpm',
      lockDir: resolvedTarget,
      gap: `dependencies: not audited (${ws.reason})`,
      counts,
    };
  }

  let pkg: Record<string, unknown> | null = null;
  if (hasPkg) {
    pkg = readJsonObject(pkgPath);
    if (!pkg) {
      return {
        tool: ws.status === 'ok' ? 'pnpm' : 'npm',
        lockDir: resolvedTarget,
        gap: 'dependencies: not audited (invalid package.json)',
        counts,
      };
    }
  }

  const isWorkspaceRoot = ws.status === 'ok' || Boolean(readPkgWorkspacePatterns(pkg)?.length);
  if (!isWorkspaceRoot && (!pkg || !hasDeclaredDependencies(pkg))) return null;

  const { tool, lockDir, hasLockfile, workspaceError } = detectDependencyTool(resolvedTarget);
  if (workspaceError) {
    return { tool, lockDir, gap: `dependencies: not audited (${workspaceError})`, counts };
  }
  if (!hasLockfile) {
    return { tool, lockDir, gap: 'dependencies: not audited (no lockfile)', counts };
  }
  if (tool === 'yarn' || tool === 'bun') {
    return {
      tool,
      lockDir,
      gap: `dependencies: not audited (${tool} lockfile not supported)`,
      counts,
    };
  }

  const command = tool === 'pnpm' ? 'pnpm audit --json' : 'npm audit --json';
  let auditStdout = '';
  let auditStderr = '';
  let execErr: {
    code?: string;
    status?: number | null;
    signal?: string | null;
    killed?: boolean;
    message?: string;
  } | null = null;

  try {
    auditStdout = execSync(command, {
      cwd: lockDir,
      encoding: 'utf-8',
      maxBuffer: 10 * 1024 * 1024,
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: 30_000,
    });
  } catch (err: unknown) {
    const e = err as {
      code?: string;
      status?: number | null;
      signal?: string | null;
      killed?: boolean;
      stdout?: string | Buffer;
      stderr?: string | Buffer;
      message?: string;
    };
    execErr = e;
    auditStdout =
      typeof e.stdout === 'string'
        ? e.stdout
        : Buffer.isBuffer(e.stdout)
          ? e.stdout.toString('utf-8')
          : '';
    auditStderr =
      typeof e.stderr === 'string'
        ? e.stderr
        : Buffer.isBuffer(e.stderr)
          ? e.stderr.toString('utf-8')
          : '';
  }

  let parsedAudit: unknown;
  let jsonParseFailed = false;
  if (auditStdout.trim().length > 0) {
    try {
      parsedAudit = JSON.parse(auditStdout);
    } catch (e) {
      jsonParseFailed = true;
      if (process.env.DEBUG || process.env.MONOMIND_DEBUG) {
        console.error(`[security-scan] failed to parse ${tool} audit output:`, e);
      }
    }
  }

  // Decide from parsed JSON first whenever stdout carried a usable audit payload.
  if (isPlainObject(parsedAudit)) {
    if (parsedAudit.error) {
      const reason = extractErrorReason(parsedAudit.error, `${tool} audit returned an error`);
      return { tool, lockDir, gap: `dependencies: not audited (${reason})`, counts };
    }
    if (tool === 'pnpm' && isPlainObject(parsedAudit.advisories)) {
      for (const rawAdv of Object.values(parsedAudit.advisories)) {
        if (!isPlainObject(rawAdv)) continue;
        const pkgName =
          typeof rawAdv.module_name === 'string' && rawAdv.module_name
            ? rawAdv.module_name
            : 'unknown';
        const title =
          typeof rawAdv.title === 'string' && rawAdv.title ? rawAdv.title : 'Vulnerability';
        pushFinding(
          findings,
          counts,
          pkgName,
          title,
          typeof rawAdv.severity === 'string' ? rawAdv.severity : 'low',
        );
      }
      return { tool, lockDir, counts };
    }
    if (tool === 'npm' && isPlainObject(parsedAudit.vulnerabilities)) {
      for (const [pkgName, rawVuln] of Object.entries(parsedAudit.vulnerabilities)) {
        if (!isPlainObject(rawVuln)) continue;
        const via = Array.isArray(rawVuln.via) ? rawVuln.via[0] : undefined;
        const title =
          isPlainObject(via) && typeof via.title === 'string' && via.title
            ? via.title
            : 'Vulnerability';
        pushFinding(
          findings,
          counts,
          pkgName,
          title,
          typeof rawVuln.severity === 'string' ? rawVuln.severity : 'low',
        );
      }
      return { tool, lockDir, counts };
    }
  }

  if (execErr) {
    if (execErr.code === 'ETIMEDOUT' || (execErr.killed && execErr.signal === 'SIGTERM')) {
      return { tool, lockDir, gap: `dependencies: not audited (${tool} audit timed out)`, counts };
    }
    if (execErr.code === 'ENOENT' || execErr.status === 127 || /\bnot found\b/i.test(auditStderr)) {
      return {
        tool,
        lockDir,
        gap: `dependencies: not audited (${tool} not found on PATH)`,
        counts,
      };
    }
    if (jsonParseFailed) {
      return {
        tool,
        lockDir,
        gap: `dependencies: not audited (failed to parse ${tool} audit output)`,
        counts,
      };
    }
    const reason =
      firstLine(auditStderr) || firstLine(execErr.message ?? '') || `${tool} audit failed`;
    return { tool, lockDir, gap: `dependencies: not audited (${reason})`, counts };
  }

  if (jsonParseFailed || auditStdout.trim().length === 0) {
    return {
      tool,
      lockDir,
      gap: `dependencies: not audited (failed to parse ${tool} audit output)`,
      counts,
    };
  }
  if (!isPlainObject(parsedAudit)) {
    return {
      tool,
      lockDir,
      gap: `dependencies: not audited (unexpected ${tool} audit output)`,
      counts,
    };
  }
  return {
    tool,
    lockDir,
    gap:
      tool === 'pnpm'
        ? 'dependencies: not audited (missing advisories in pnpm audit output)'
        : 'dependencies: not audited (missing vulnerabilities in npm audit output)',
    counts,
  };
}
