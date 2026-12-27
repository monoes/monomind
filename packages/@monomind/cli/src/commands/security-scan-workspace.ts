/**
 * Workspace manifest parsing (`pnpm-workspace.yaml` and `package.json#workspaces`)
 * and glob matching for `security scan` dependency auditing.
 */

import { readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { parseDocument } from 'yaml';
import type { DependencyTool } from './security-scan-deps.js';

export type PnpmWorkspaceInfo =
  { status: 'absent' } | { status: 'ok'; patterns: string[] } | { status: 'error'; reason: string };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function readJsonObject(filePath: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, 'utf-8'));
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function readPnpmWorkspace(dir: string): PnpmWorkspaceInfo {
  const wsPath = join(dir, 'pnpm-workspace.yaml');
  let content = '';
  try {
    content = readFileSync(wsPath, 'utf-8');
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') return { status: 'absent' };
    return {
      status: 'error',
      reason: `cannot read pnpm-workspace.yaml${code ? ` (${code})` : ''}`,
    };
  }
  try {
    const doc = parseDocument(content);
    if (doc.errors.length > 0) return { status: 'error', reason: 'invalid pnpm-workspace.yaml' };
    const parsed: unknown = doc.toJS();
    if (!isPlainObject(parsed)) return { status: 'error', reason: 'invalid pnpm-workspace.yaml' };
    if (!('packages' in parsed)) return { status: 'ok', patterns: [] };
    if (
      !Array.isArray(parsed.packages) ||
      !parsed.packages.every((item): item is string => typeof item === 'string')
    ) {
      return { status: 'error', reason: 'invalid pnpm-workspace.yaml' };
    }
    return { status: 'ok', patterns: parsed.packages };
  } catch {
    return { status: 'error', reason: 'invalid pnpm-workspace.yaml' };
  }
}

export function readPkgWorkspacePatterns(pkg: Record<string, unknown> | null): string[] | null {
  if (!pkg) return null;
  const ws = pkg.workspaces;
  const list = Array.isArray(ws)
    ? ws
    : isPlainObject(ws) && Array.isArray(ws.packages)
      ? ws.packages
      : null;
  return list ? list.filter((item): item is string => typeof item === 'string') : null;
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

export function workspaceIncludesTarget(
  workspaceDir: string,
  targetDir: string,
  tool: DependencyTool,
): { included: boolean; error?: string } {
  const ws = readPnpmWorkspace(workspaceDir);
  if (ws.status === 'error') return { included: false, error: ws.reason };
  const pkg = readJsonObject(join(workspaceDir, 'package.json'));
  const pnpmPatterns = ws.status === 'ok' ? ws.patterns : null;
  const pkgPatterns = readPkgWorkspacePatterns(pkg);
  const patterns = tool === 'pnpm' ? (pnpmPatterns ?? pkgPatterns) : (pkgPatterns ?? pnpmPatterns);
  if (!patterns || patterns.length === 0) return { included: false };

  const rel = relative(workspaceDir, targetDir).split(sep).join('/');
  if (!rel || rel.startsWith('..')) return { included: false };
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
  return { included };
}
