/**
 * Dependency auditing for `security scan` — picks the package manager from
 * the nearest lockfile up to the git root, parses npm and pnpm audit JSON,
 * and surfaces every failure or unsupported lockfile as an explicit coverage
 * gap instead of reporting a clean scan.
 */

import { execSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { output } from '../output.js';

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

function addCount(counts: DependencyCounts, sev: 'critical' | 'high' | 'medium' | 'low'): void {
  counts[sev]++;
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

/**
 * Walk upward from `targetDir` to the nearest directory containing a lockfile,
 * stopping after the git root (if one is present) or the filesystem root.
 */
export function detectDependencyTool(targetDir: string): {
  tool: DependencyTool;
  lockDir: string;
} {
  let start = resolve(targetDir);
  try {
    if (statSync(start).isFile()) start = dirname(start);
  } catch {
    /* leave as resolved path */
  }

  let dir = start;
  while (true) {
    if (existsSync(join(dir, 'pnpm-lock.yaml'))) return { tool: 'pnpm', lockDir: dir };
    if (
      existsSync(join(dir, 'package-lock.json')) ||
      existsSync(join(dir, 'npm-shrinkwrap.json'))
    ) {
      return { tool: 'npm', lockDir: dir };
    }
    if (existsSync(join(dir, 'yarn.lock'))) return { tool: 'yarn', lockDir: dir };
    if (existsSync(join(dir, 'bun.lock')) || existsSync(join(dir, 'bun.lockb'))) {
      return { tool: 'bun', lockDir: dir };
    }
    if (existsSync(join(dir, '.git'))) break;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  return { tool: 'npm', lockDir: start };
}

export function auditDependencies(
  targetDir: string,
  findings: DependencyFinding[],
): DependencyAuditResult | null {
  const resolvedTarget = resolve(targetDir);
  if (!existsSync(join(resolvedTarget, 'package.json'))) return null;

  const { tool, lockDir } = detectDependencyTool(resolvedTarget);
  const counts = zeroCounts();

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
    const stdout =
      typeof e.stdout === 'string'
        ? e.stdout
        : Buffer.isBuffer(e.stdout)
          ? e.stdout.toString('utf-8')
          : '';
    const stderr =
      typeof e.stderr === 'string'
        ? e.stderr
        : Buffer.isBuffer(e.stderr)
          ? e.stderr.toString('utf-8')
          : '';

    if (e.code === 'ETIMEDOUT' || (e.killed && e.signal === 'SIGTERM')) {
      return { tool, lockDir, gap: `dependencies: not audited (${tool} audit timed out)`, counts };
    }
    if (e.code === 'ENOENT' || e.status === 127 || /\bnot found\b/i.test(stderr)) {
      return {
        tool,
        lockDir,
        gap: `dependencies: not audited (${tool} not found on PATH)`,
        counts,
      };
    }
    if (stdout.trim().length > 0) {
      auditStdout = stdout;
    } else {
      const reason = firstLine(stderr) || firstLine(e.message ?? '') || `${tool} audit failed`;
      return { tool, lockDir, gap: `dependencies: not audited (${reason})`, counts };
    }
  }

  let audit: unknown;
  try {
    audit = JSON.parse(auditStdout);
  } catch (e) {
    if (process.env.DEBUG || process.env.MONOMIND_DEBUG) {
      console.error(`[security-scan] failed to parse ${tool} audit output:`, e);
    }
    return {
      tool,
      lockDir,
      gap: `dependencies: not audited (failed to parse ${tool} audit output)`,
      counts,
    };
  }

  if (!isPlainObject(audit)) {
    return {
      tool,
      lockDir,
      gap: `dependencies: not audited (unexpected ${tool} audit output)`,
      counts,
    };
  }

  if (audit.error) {
    const reason = extractErrorReason(audit.error, `${tool} audit returned an error`);
    return { tool, lockDir, gap: `dependencies: not audited (${reason})`, counts };
  }

  if (tool === 'pnpm') {
    if (!isPlainObject(audit.advisories)) {
      return {
        tool,
        lockDir,
        gap: 'dependencies: not audited (missing advisories in pnpm audit output)',
        counts,
      };
    }
    for (const rawAdv of Object.values(audit.advisories)) {
      if (!isPlainObject(rawAdv)) continue;
      const pkg =
        typeof rawAdv.module_name === 'string' && rawAdv.module_name
          ? rawAdv.module_name
          : 'unknown';
      const title =
        typeof rawAdv.title === 'string' && rawAdv.title ? rawAdv.title : 'Vulnerability';
      const { label, rawSeverity } = formatSeverity(
        typeof rawAdv.severity === 'string' ? rawAdv.severity : 'low',
      );
      addCount(counts, rawSeverity);
      findings.push({
        severity: label,
        type: 'Dependency CVE',
        location: `package.json:${pkg}`,
        description: title.substring(0, 35),
        rawSeverity,
      });
    }
    return { tool, lockDir, counts };
  }

  if (!isPlainObject(audit.vulnerabilities)) {
    return {
      tool,
      lockDir,
      gap: 'dependencies: not audited (missing vulnerabilities in npm audit output)',
      counts,
    };
  }

  for (const [pkg, rawVuln] of Object.entries(audit.vulnerabilities)) {
    if (!isPlainObject(rawVuln)) continue;
    const via = Array.isArray(rawVuln.via) ? rawVuln.via[0] : undefined;
    const title =
      isPlainObject(via) && typeof via.title === 'string' && via.title
        ? via.title
        : 'Vulnerability';
    const { label, rawSeverity } = formatSeverity(
      typeof rawVuln.severity === 'string' ? rawVuln.severity : 'low',
    );
    addCount(counts, rawSeverity);
    findings.push({
      severity: label,
      type: 'Dependency CVE',
      location: `package.json:${pkg}`,
      description: title.substring(0, 35),
      rawSeverity,
    });
  }

  return { tool, lockDir, counts };
}
