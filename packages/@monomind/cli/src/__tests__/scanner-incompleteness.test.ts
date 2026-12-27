/**
 * Regression tests for "an error must never be presentable as a successful zero".
 *
 * Three separate scanners/readers used to swallow their own failures and return
 * an empty/clean-looking result:
 *   (a) security secret scanner  — unreadable dirs + depth truncation
 *   (b) embeddings_neural drift/consolidate — read singleton before init
 *   (c) getGitDiffNumstat        — git failure returned []
 */

import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const execSyncMock = vi.hoisted(() => vi.fn());

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    execSync: (...args: unknown[]) => execSyncMock(...args),
  };
});

import {
  createScanCoverage,
  findSecretsInDir,
  type SecretFinding,
  scanCommand,
  scanWasIncomplete,
} from '../commands/security-scan.js';
import { getGitDiffNumstat } from '../monovector/diff-classifier.js';
import type { CommandContext } from '../types.js';

// Assembled at runtime so the repo's own secret gate does not flag this file.
const FAKE_AWS_KEY = `${['A', 'K', 'I', 'A'].join('')}ABCDEFGHIJKLMNOP`;
const SECRET_LINE = `const k = "${FAKE_AWS_KEY}";\n`;

let tmp: string;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'scan-incomplete-'));
});

afterEach(() => {
  try {
    chmodSync(join(tmp, 'locked'), 0o755);
  } catch {
    /* may not exist */
  }
  rmSync(tmp, { recursive: true, force: true });
});

// ─── (a) secret scanner ──────────────────────────────────────────────────────

describe('findSecretsInDir coverage reporting', () => {
  it('records unreadable directories instead of silently returning clean', () => {
    const locked = join(tmp, 'locked');
    mkdirSync(locked);
    writeFileSync(join(locked, 'creds.ts'), SECRET_LINE);
    chmodSync(locked, 0o000);

    const findings: SecretFinding[] = [];
    const coverage = createScanCoverage();
    findSecretsInDir(tmp, 5, tmp, findings, coverage);

    // The secret inside the locked dir is unreachable — that must be visible.
    expect(findings).toHaveLength(0);
    expect(coverage.unreadableDirs.length).toBeGreaterThan(0);
    expect(scanWasIncomplete(coverage)).toBe(true);
  });

  it('records directories cut off by the depth limit', () => {
    // depth limit 2 => tmp (2) -> a (1) -> b (0, truncated)
    const deep = join(tmp, 'a', 'b');
    mkdirSync(deep, { recursive: true });
    writeFileSync(join(deep, 'creds.ts'), SECRET_LINE);

    const findings: SecretFinding[] = [];
    const coverage = createScanCoverage();
    findSecretsInDir(tmp, 2, tmp, findings, coverage);

    expect(findings).toHaveLength(0);
    expect(coverage.depthTruncatedDirs.length).toBeGreaterThan(0);
    expect(scanWasIncomplete(coverage)).toBe(true);
  });

  it('reports a genuinely complete clean scan as complete', () => {
    writeFileSync(join(tmp, 'ok.ts'), 'export const x = 1;\n');

    const findings: SecretFinding[] = [];
    const coverage = createScanCoverage();
    findSecretsInDir(tmp, 5, tmp, findings, coverage);

    expect(findings).toHaveLength(0);
    expect(scanWasIncomplete(coverage)).toBe(false);
    expect(coverage.filesScanned).toBe(1);
  });

  it('still finds secrets and counts scanned files', () => {
    writeFileSync(join(tmp, 'bad.ts'), SECRET_LINE);

    const findings: SecretFinding[] = [];
    const coverage = createScanCoverage();
    findSecretsInDir(tmp, 5, tmp, findings, coverage);

    expect(findings).toHaveLength(1);
    expect(coverage.filesScanned).toBe(1);
    expect(scanWasIncomplete(coverage)).toBe(false);
  });
});

// ─── (c) git diff ────────────────────────────────────────────────────────────

describe('getGitDiffNumstat git failure', () => {
  it('throws instead of returning an empty (clean-looking) diff', () => {
    const cwd = process.cwd();
    try {
      process.chdir(tmp); // not a git repo
      // unique ref so the module-level diff cache cannot serve a stale hit
      const ref = `HEAD~${Math.floor(Math.random() * 100000)}`;
      expect(() => getGitDiffNumstat(ref)).toThrow(/git diff failed for ref/i);
    } finally {
      process.chdir(cwd);
    }
  });

  it('analyze_diff-* MCP handlers report an error, not "0 files changed"', async () => {
    const { analyzeTools } = await import('../mcp-tools/analyze-tools.js');
    const cwd = process.cwd();
    try {
      process.chdir(tmp); // not a git repo
      for (const name of [
        'analyze_diff-risk',
        'analyze_diff-classify',
        'analyze_diff-stats',
        'analyze_diff-reviewers',
        'analyze_diff',
      ]) {
        const tool = analyzeTools.find((t) => t.name === name);
        expect(tool, `${name} missing`).toBeDefined();
        const ref = `HEAD~${Math.floor(Math.random() * 100000)}`;
        const res = (await tool?.handler({ ref })) as Record<string, unknown>;
        expect(res.error, `${name} should report an error`).toBe(true);
        expect(String(res.message)).toMatch(/git diff failed/i);
      }
    } finally {
      process.chdir(cwd);
    }
  });
});

// ─── (d) dependency audit incompleteness ─────────────────────────────────────

describe('security scan dependency audit incompleteness', () => {
  let prevCwd: string;
  let projDir: string;
  let stdout: string;
  let stderr: string;

  function makeCtx(flags: Record<string, unknown> = {}): CommandContext {
    return {
      args: [],
      flags: { _: [], type: 'deps', ...flags } as CommandContext['flags'],
      cwd: projDir,
      interactive: false,
    };
  }

  beforeEach(() => {
    execSyncMock.mockReset();
    prevCwd = process.cwd();
    projDir = realpathSync(mkdtempSync(join(tmpdir(), 'scan-deps-')));
    mkdirSync(join(projDir, '.git'));
    process.chdir(projDir);
    stdout = '';
    stderr = '';
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
      stdout += String(chunk);
      return true;
    });
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
      stderr += String(chunk);
      return true;
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.chdir(prevCwd);
    rmSync(projDir, { recursive: true, force: true });
  });

  it('runs pnpm audit for pnpm-lock.yaml, maps advisories, and exits non-zero', async () => {
    writeFileSync(
      join(projDir, 'package.json'),
      JSON.stringify({ name: 'demo', dependencies: { lodash: '4.17.11' } }),
    );
    writeFileSync(join(projDir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');

    const pnpmOutput = JSON.stringify({
      advisories: {
        '1095458': {
          severity: 'high',
          title: 'Prototype Pollution in lodash',
          module_name: 'lodash',
        },
      },
    });
    execSyncMock.mockImplementationOnce(() => {
      const err = new Error('pnpm audit exited 1') as Error & { status: number; stdout: string };
      err.status = 1;
      err.stdout = pnpmOutput;
      throw err;
    });

    const res = await scanCommand.action!(makeCtx());
    expect(execSyncMock).toHaveBeenCalledWith(
      'pnpm audit --json',
      expect.objectContaining({ cwd: projDir }),
    );
    expect(res?.success).toBe(false);
    expect(stdout + stderr).toContain('lodash');
    expect(stdout + stderr).toContain('Prototype Pollution');
  });

  it('walks up to git root to find nearest pnpm-lock.yaml for a workspace package', async () => {
    writeFileSync(join(projDir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');
    writeFileSync(join(projDir, 'pnpm-workspace.yaml'), "packages:\n  - 'packages/*'\n");
    const subDir = join(projDir, 'packages', 'app');
    mkdirSync(subDir, { recursive: true });
    writeFileSync(
      join(subDir, 'package.json'),
      JSON.stringify({ name: 'app', dependencies: { lodash: '4.17.21' } }),
    );
    process.chdir(subDir);

    execSyncMock.mockReturnValueOnce(JSON.stringify({ advisories: {} }));

    const res = await scanCommand.action!(makeCtx());
    expect(execSyncMock).toHaveBeenCalledWith('pnpm audit --json', expect.any(Object));
    expect(res?.success).toBe(true);
  });

  it('reports not audited (no lockfile) instead of auditing an unrelated parent package-lock.json', async () => {
    const outerDir = realpathSync(mkdtempSync(join(tmpdir(), 'scan-outer-')));
    writeFileSync(join(outerDir, 'package-lock.json'), '{}');
    const subDir = join(outerDir, 'child-pkg');
    mkdirSync(subDir, { recursive: true });
    writeFileSync(
      join(subDir, 'package.json'),
      JSON.stringify({ name: 'child-pkg', dependencies: { lodash: '4.17.11' } }),
    );
    process.chdir(subDir);

    execSyncMock.mockReturnValueOnce(JSON.stringify({ vulnerabilities: {} }));

    const res = await scanCommand.action!(makeCtx());
    expect(execSyncMock).not.toHaveBeenCalled();
    expect(res?.success).toBe(false);
    expect(stdout + stderr).toMatch(/dependencies: not audited \(no lockfile\)/i);
  });

  it('reports not audited (no lockfile) for a standalone examples package outside workspace globs', async () => {
    writeFileSync(join(projDir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');
    writeFileSync(join(projDir, 'pnpm-workspace.yaml'), "packages:\n  - 'packages/*'\n");
    const exampleDir = join(projDir, 'examples', 'demo');
    mkdirSync(exampleDir, { recursive: true });
    writeFileSync(
      join(exampleDir, 'package.json'),
      JSON.stringify({ name: 'demo-example', dependencies: { lodash: '4.17.11' } }),
    );
    process.chdir(exampleDir);

    execSyncMock.mockReturnValueOnce(JSON.stringify({ advisories: {} }));

    const res = await scanCommand.action!(makeCtx());
    expect(execSyncMock).not.toHaveBeenCalled();
    expect(res?.success).toBe(false);
    expect(stdout + stderr).toMatch(/dependencies: not audited \(no lockfile\)/i);
  });

  it('treats a package.json without any dependencies as complete with nothing to audit', async () => {
    writeFileSync(join(projDir, 'package.json'), JSON.stringify({ name: 'a', version: '1.0.0' }));

    execSyncMock.mockImplementationOnce(() => {
      const err = new Error('npm audit failed') as Error & { status: number; stdout: string };
      err.status = 1;
      err.stdout = JSON.stringify({ error: { code: 'ENOLOCK', summary: 'No lockfile' } });
      throw err;
    });

    const res = await scanCommand.action!(makeCtx());
    expect(execSyncMock).not.toHaveBeenCalled();
    expect(res?.success).toBe(true);
    expect(stdout + stderr).not.toMatch(/not audited|INCOMPLETE/i);
  });

  it('parses JSON advisories first even when pnpm exits non-zero with "not found" in stderr', async () => {
    writeFileSync(
      join(projDir, 'package.json'),
      JSON.stringify({ name: 'demo', dependencies: { lodash: '4.17.11' } }),
    );
    writeFileSync(join(projDir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');

    execSyncMock.mockImplementationOnce(() => {
      const err = new Error('pnpm audit exited 1') as Error & {
        status: number;
        stdout: string;
        stderr: string;
      };
      err.status = 1;
      err.stdout = JSON.stringify({
        advisories: {
          '1095458': {
            severity: 'critical',
            title: 'Prototype Pollution in lodash',
            module_name: 'lodash',
          },
        },
      });
      err.stderr = 'WARN patched version not found in registry cache';
      throw err;
    });

    const res = await scanCommand.action!(makeCtx());
    expect(res?.success).toBe(false);
    expect(stdout + stderr).toContain('lodash');
    expect(stdout + stderr).toContain('Prototype Pollution');
    expect(stdout + stderr).not.toMatch(/pnpm not found/i);
  });

  it('reports dependencies not audited and fails when pnpm is not on PATH', async () => {
    writeFileSync(
      join(projDir, 'package.json'),
      JSON.stringify({ name: 'demo', dependencies: { lodash: '4.17.11' } }),
    );
    writeFileSync(join(projDir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');

    execSyncMock.mockImplementationOnce(() => {
      const err = new Error('spawnSync pnpm ENOENT') as Error & {
        code: string;
        status: number;
        stdout: string;
        stderr: string;
      };
      err.code = 'ENOENT';
      err.status = 127;
      err.stdout = '';
      err.stderr = 'pnpm: command not found';
      throw err;
    });

    const res = await scanCommand.action!(makeCtx());
    expect(res?.success).toBe(false);
    expect(stdout + stderr).toMatch(/dependencies: not audited/i);
    expect(stdout + stderr).not.toContain('No security issues found!');
  });

  it('reports dependencies not audited and fails on error object, missing keys, bad JSON, or timeout', async () => {
    writeFileSync(
      join(projDir, 'package.json'),
      JSON.stringify({ name: 'demo', dependencies: { lodash: '4.17.11' } }),
    );
    writeFileSync(join(projDir, 'package-lock.json'), '{}');

    // 1. error object (e.g. ENOLOCK)
    execSyncMock.mockImplementationOnce(() => {
      const err = new Error('npm audit failed') as Error & { status: number; stdout: string };
      err.status = 1;
      err.stdout = JSON.stringify({ error: { code: 'ENOLOCK', summary: 'No lockfile' } });
      throw err;
    });
    const r1 = await scanCommand.action!(makeCtx());
    expect(r1?.success).toBe(false);
    expect(stdout + stderr).toMatch(/dependencies: not audited.*ENOLOCK/i);

    // 2. missing keys
    stdout = '';
    stderr = '';
    execSyncMock.mockReturnValueOnce('{}');
    const r2 = await scanCommand.action!(makeCtx());
    expect(r2?.success).toBe(false);
    expect(stdout + stderr).toMatch(/dependencies: not audited/i);

    // 3. invalid JSON
    stdout = '';
    stderr = '';
    execSyncMock.mockReturnValueOnce('not-json');
    const r3 = await scanCommand.action!(makeCtx());
    expect(r3?.success).toBe(false);
    expect(stdout + stderr).toMatch(/dependencies: not audited/i);

    // 4. timeout
    stdout = '';
    stderr = '';
    execSyncMock.mockImplementationOnce(() => {
      const err = new Error('Command timed out') as Error & { code: string; stdout: string };
      err.code = 'ETIMEDOUT';
      err.stdout = '';
      throw err;
    });
    const r4 = await scanCommand.action!(makeCtx());
    expect(r4?.success).toBe(false);
    expect(stdout + stderr).toMatch(/dependencies: not audited.*timed out/i);
  });

  it('reports not supported gap and fails for yarn.lock and bun.lock', async () => {
    writeFileSync(
      join(projDir, 'package.json'),
      JSON.stringify({ name: 'demo', dependencies: { lodash: '4.17.11' } }),
    );
    writeFileSync(join(projDir, 'yarn.lock'), '# yarn lockfile v1\n');

    const rYarn = await scanCommand.action!(makeCtx());
    expect(execSyncMock).not.toHaveBeenCalled();
    expect(rYarn?.success).toBe(false);
    expect(stdout + stderr).toMatch(/dependencies: not audited.*not supported/i);

    rmSync(join(projDir, 'yarn.lock'));
    writeFileSync(join(projDir, 'bun.lock'), '{}');
    stdout = '';
    stderr = '';

    const rBun = await scanCommand.action!(makeCtx());
    expect(execSyncMock).not.toHaveBeenCalled();
    expect(rBun?.success).toBe(false);
    expect(stdout + stderr).toMatch(/dependencies: not audited.*not supported/i);
  });

  it('keeps clean behaviour when there is no package.json', async () => {
    const res = await scanCommand.action!(makeCtx());
    expect(execSyncMock).not.toHaveBeenCalled();
    expect(res?.success).toBe(true);
  });

  it('uses pnpm audit --fix when --fix is passed in a pnpm project', async () => {
    writeFileSync(
      join(projDir, 'package.json'),
      JSON.stringify({ name: 'demo', dependencies: { lodash: '4.17.11' } }),
    );
    writeFileSync(join(projDir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');

    execSyncMock
      .mockImplementationOnce(() => {
        const err = new Error('exit 1') as Error & { status: number; stdout: string };
        err.status = 1;
        err.stdout = JSON.stringify({
          advisories: {
            '1': { severity: 'high', title: 'Prototype Pollution', module_name: 'lodash' },
          },
        });
        throw err;
      })
      .mockReturnValueOnce('');

    await scanCommand.action!(makeCtx({ fix: true }));
    expect(execSyncMock).toHaveBeenNthCalledWith(
      2,
      'pnpm audit --fix',
      expect.objectContaining({ cwd: projDir }),
    );
  });
});
