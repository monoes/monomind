/**
 * Dependency auditing for `security scan` — picks the package manager from
 * the nearest governing lockfile (the target directory itself, or an ancestor
 * workspace root whose workspace globs include the target), parses npm and
 * pnpm audit JSON before inspecting stderr/exit codes, treats zero-dependency
 * packages as complete, and surfaces every unaudited case as a coverage gap.
 */

import { execSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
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

function readJsonObject(filePath: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, 'utf-8'));
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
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

function parseYamlListItem(raw: string): string {
  const t = raw.trim();
  if ((t.startsWith("'") && t.includes("'", 1)) || (t.startsWith('"') && t.includes('"', 1))) {
    return t.slice(1, t.indexOf(t[0], 1)).trim();
  }
  return t.replace(/\s+#.*$/, '').trim();
}

function readPnpmWorkspacePatterns(dir: string): string[] | null {
  const wsPath = join(dir, 'pnpm-workspace.yaml');
  if (!existsSync(wsPath)) return null;
  let content = '';
  try {
    content = readFileSync(wsPath, 'utf-8');
  } catch {
    return null;
  }
  const patterns: string[] = [];
  let inPackages = false;
  for (const line of content.split(/\r?\n/)) {
    if (/^\s*(?:#|$)/.test(line)) continue;
    if (!inPackages) {
      const top = line.match(/^packages\s*:\s*(.*)$/);
      if (!top) continue;
      const inline = top[1].replace(/\s+#.*$/, '').trim();
      if (inline.startsWith('[') && inline.endsWith(']')) {
        for (const p of inline.slice(1, -1).split(',')) {
          const item = parseYamlListItem(p);
          if (item) patterns.push(item);
        }
        return patterns;
      }
      inPackages = true;
      continue;
    }
    if (/^[^\s#]/.test(line)) break;
    const m = line.match(/^\s*-\s*(.+)$/);
    if (m) {
      const item = parseYamlListItem(m[1]);
      if (item) patterns.push(item);
    }
  }
  return patterns;
}

function readPkgWorkspacePatterns(pkg: Record<string, unknown> | null): string[] | null {
  if (!pkg) return null;
  const ws = pkg.workspaces;
  const list = Array.isArray(ws)
    ? ws
    : isPlainObject(ws) && Array.isArray(ws.packages)
      ? ws.packages
      : null;
  return list ? list.filter((item): item is string => typeof item === 'string') : null;
}

function isWorkspaceRootDir(dir: string, pkg: Record<string, unknown>): boolean {
  const pnpm = readPnpmWorkspacePatterns(dir);
  if (pnpm && pnpm.length > 0) return true;
  const npm = readPkgWorkspacePatterns(pkg);
  return Boolean(npm && npm.length > 0);
}

function segmentToRegExp(seg: string): RegExp {
  let re = '^';
  for (let i = 0; i < seg.length; i++) {
    const ch = seg[i];
    if (ch === '*') re += '.*';
    else if (ch === '?') re += '.';
    else if (ch === '{') {
      const close = seg.indexOf('}', i + 1);
      if (close !== -1) {
        const alts = seg
          .slice(i + 1, close)
          .split(',')
          .map((a) =>
            a
              .replace(/[.+^$()[\]\\]/g, '\\$&')
              .replace(/\*/g, '.*')
              .replace(/\?/g, '.'),
          );
        re += `(?:${alts.join('|')})`;
        i = close;
      } else re += '\\{';
    } else re += ch.replace(/[.+^$()[\]\\}]/g, '\\$&');
  }
  return new RegExp(`${re}$`);
}

function matchGlobSegments(patSegs: string[], pathSegs: string[], pi: number, si: number): boolean {
  if (pi === patSegs.length) return si === pathSegs.length;
  if (patSegs[pi] === '**') {
    return (
      matchGlobSegments(patSegs, pathSegs, pi + 1, si) ||
      (si < pathSegs.length && matchGlobSegments(patSegs, pathSegs, pi, si + 1))
    );
  }
  if (si >= pathSegs.length) return false;
  return (
    segmentToRegExp(patSegs[pi]).test(pathSegs[si]) &&
    matchGlobSegments(patSegs, pathSegs, pi + 1, si + 1)
  );
}

function workspaceIncludesTarget(
  workspaceDir: string,
  targetDir: string,
  tool: DependencyTool,
): boolean {
  const pkg = readJsonObject(join(workspaceDir, 'package.json'));
  const patterns =
    tool === 'pnpm'
      ? (readPnpmWorkspacePatterns(workspaceDir) ?? readPkgWorkspacePatterns(pkg))
      : (readPkgWorkspacePatterns(pkg) ?? readPnpmWorkspacePatterns(workspaceDir));
  if (!patterns || patterns.length === 0) return false;

  const rel = relative(workspaceDir, targetDir).split(sep).join('/');
  if (!rel || rel.startsWith('..')) return false;
  const pathSegs = rel.split('/').filter(Boolean);

  let included = false;
  for (const raw of patterns) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const negated = trimmed.startsWith('!');
    const norm = (negated ? trimmed.slice(1) : trimmed)
      .replace(/\\/g, '/')
      .replace(/^(?:\.\/|\/)+/, '')
      .replace(/\/package\.json$/, '')
      .replace(/\/+$/, '');
    if (!norm) continue;
    if (matchGlobSegments(norm.split('/').filter(Boolean), pathSegs, 0, 0)) {
      included = !negated;
    }
  }
  return included;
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
} {
  let start = resolve(targetDir);
  try {
    if (statSync(start).isFile()) start = dirname(start);
  } catch {
    /* leave as resolved path */
  }

  const direct = findLockfileTool(start);
  if (direct) return { tool: direct, lockDir: start, hasLockfile: true };

  let dir = start;
  while (!existsSync(join(dir, '.git'))) {
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
    const parentTool = findLockfileTool(dir);
    if (parentTool) {
      if (workspaceIncludesTarget(dir, start, parentTool)) {
        return { tool: parentTool, lockDir: dir, hasLockfile: true };
      }
      break;
    }
  }

  return { tool: 'npm', lockDir: start, hasLockfile: false };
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
  const pkgPath = join(resolvedTarget, 'package.json');
  if (!existsSync(pkgPath)) return null;

  const counts = zeroCounts();
  const pkg = readJsonObject(pkgPath);
  if (!pkg) {
    return {
      tool: 'npm',
      lockDir: resolvedTarget,
      gap: 'dependencies: not audited (invalid package.json)',
      counts,
    };
  }
  if (!hasDeclaredDependencies(pkg) && !isWorkspaceRootDir(resolvedTarget, pkg)) return null;

  const { tool, lockDir, hasLockfile } = detectDependencyTool(resolvedTarget);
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
