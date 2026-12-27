/**
 * Regression tests for CMD-1: `security scan --output json|sarif` used to be
 * accepted flags that were never read. This validates the adapter that feeds
 * security-scan findings into monograph's real SARIF exporter, and the JSON
 * output shape.
 */

import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { exportHealthSarif as monographExportHealthSarif } from '@monoes/monograph';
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
  exportHealthSarif,
  exportHealthSarifFallback,
  findingsToSarif,
  scanCommand,
} from '../commands/security-scan.js';
import type { CommandContext } from '../types.js';

describe('findingsToSarif', () => {
  it('parses a "path:line" location into filePath + startLine/endLine', () => {
    const [result] = findingsToSarif([
      {
        type: 'Hardcoded Secret',
        location: 'src/foo.ts:42',
        description: 'AWS Access Key',
        rawSeverity: 'high',
      },
    ]);
    expect(result.filePath).toBe('src/foo.ts');
    expect(result.startLine).toBe(42);
    expect(result.endLine).toBe(42);
    expect(result.ruleId).toBe('security-scan/hardcoded-secret');
    expect(result.severity).toBe('error');
  });

  it('falls back to line 0 when the location has no numeric suffix', () => {
    const [result] = findingsToSarif([
      {
        type: 'Dependency CVE',
        location: 'package.json:lodash',
        description: 'Prototype pollution',
        rawSeverity: 'critical',
      },
    ]);
    expect(result.filePath).toBe('package.json:lodash');
    expect(result.startLine).toBe(0);
    expect(result.severity).toBe('error');
  });

  it('maps medium severity to warning and low to note', () => {
    const [medium, low] = findingsToSarif([
      {
        type: 'Eval Usage',
        location: 'a.ts:1',
        description: 'eval() can execute arbitrary code',
        rawSeverity: 'medium',
      },
      {
        type: 'Info Finding',
        location: 'b.ts:2',
        description: 'informational',
        rawSeverity: 'low',
      },
    ]);
    expect(medium.severity).toBe('warning');
    expect(low.severity).toBe('note');
  });

  it('slugifies multi-word finding types into rule ids', () => {
    const [result] = findingsToSarif([
      {
        type: 'React XSS',
        location: 'a.tsx:3',
        description: 'React XSS risk',
        rawSeverity: 'medium',
      },
    ]);
    expect(result.ruleId).toBe('security-scan/react-xss');
  });
});

describe('exportHealthSarif reuse (real monograph exporter, not reimplemented)', () => {
  it('produces a valid SARIF 2.1.0 document from adapted security-scan findings via monograph', () => {
    const findings = findingsToSarif([
      {
        type: 'Hardcoded Secret',
        location: 'src/config.ts:10',
        description: 'Hardcoded Password',
        rawSeverity: 'high',
      },
    ]);
    const doc = monographExportHealthSarif(findings, process.cwd());

    expect(doc.version).toBe('2.1.0');
    expect(doc.runs).toHaveLength(1);
    expect(doc.runs[0].results).toHaveLength(1);
    expect(doc.runs[0].results[0].ruleId).toBe('security-scan/hardcoded-secret');
    expect(doc.runs[0].results[0].message.text).toBe('Hardcoded Password');
    expect(doc.runs[0].results[0].locations[0].physicalLocation.region?.startLine).toBe(10);
  });

  it('produces a valid SARIF 2.1.0 document via CLI exportHealthSarif wrapper', () => {
    const findings = findingsToSarif([
      {
        type: 'Hardcoded Secret',
        location: 'src/config.ts:10',
        description: 'Hardcoded Password',
        rawSeverity: 'high',
      },
    ]);
    const doc = exportHealthSarif(findings, process.cwd());

    expect(doc.version).toBe('2.1.0');
    expect(doc.runs).toHaveLength(1);
    expect(doc.runs[0].results).toHaveLength(1);
    expect(doc.runs[0].results[0].ruleId).toBe('security-scan/hardcoded-secret');
  });

  it('produces a valid SARIF 2.1.0 document via exportHealthSarifFallback when upstream export is missing', () => {
    const findings = findingsToSarif([
      {
        type: 'Hardcoded Secret',
        location: 'src/config.ts:10',
        description: 'Hardcoded Password',
        rawSeverity: 'high',
      },
    ]);
    const doc = exportHealthSarifFallback(findings, process.cwd());

    expect(doc.version).toBe('2.1.0');
    expect(doc.runs).toHaveLength(1);
    expect(doc.runs[0].results).toHaveLength(1);
    expect(doc.runs[0].results[0].ruleId).toBe('security-scan/hardcoded-secret');
    expect(doc.runs[0].results[0].message.text).toBe('Hardcoded Password');
    expect(doc.runs[0].results[0].locations[0].physicalLocation.region?.startLine).toBe(10);
  });
});

describe('security scan -o json dependency audit coverage', () => {
  let prevCwd: string;
  let projDir: string;
  let stdout: string;

  function makeCtx(flags: Record<string, unknown> = {}): CommandContext {
    return {
      args: [],
      flags: { _: [], output: 'json', type: 'deps', ...flags } as CommandContext['flags'],
      cwd: projDir,
      interactive: false,
    };
  }

  beforeEach(() => {
    execSyncMock.mockReset();
    prevCwd = process.cwd();
    projDir = realpathSync(mkdtempSync(join(tmpdir(), 'scan-out-deps-')));
    mkdirSync(join(projDir, '.git'));
    process.chdir(projDir);
    stdout = '';
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
      stdout += String(chunk);
      return true;
    });
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.chdir(prevCwd);
    rmSync(projDir, { recursive: true, force: true });
  });

  it('sets coverage.complete false with a gap when pnpm is missing', async () => {
    writeFileSync(
      join(projDir, 'package.json'),
      JSON.stringify({ name: 'demo', dependencies: { lodash: '4.17.11' } }),
    );
    writeFileSync(join(projDir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');

    execSyncMock.mockImplementationOnce(() => {
      const err = new Error('pnpm not found') as Error & { code: string; stdout: string };
      err.code = 'ENOENT';
      err.stdout = '';
      throw err;
    });

    const res = await scanCommand.action!(makeCtx());
    expect(res?.success).toBe(false);
    const doc = JSON.parse(stdout);
    expect(doc.coverage.complete).toBe(false);
    expect(doc.coverage.gaps).toEqual(
      expect.arrayContaining([expect.stringMatching(/dependencies: not audited/i)]),
    );
  });

  it('emits pnpm advisories in JSON findings and exits non-zero', async () => {
    writeFileSync(
      join(projDir, 'package.json'),
      JSON.stringify({ name: 'demo', dependencies: { lodash: '4.17.11' } }),
    );
    writeFileSync(join(projDir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');

    execSyncMock.mockImplementationOnce(() => {
      const err = new Error('exit 1') as Error & { status: number; stdout: string };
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
      throw err;
    });

    const res = await scanCommand.action!(makeCtx());
    expect(res?.success).toBe(false);
    const doc = JSON.parse(stdout);
    expect(doc.coverage.complete).toBe(true);
    expect(doc.summary.critical).toBe(1);
    expect(doc.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          severity: 'critical',
          type: 'Dependency CVE',
          location: 'package.json:lodash',
        }),
      ]),
    );
  });

  it('sets coverage.complete false with no lockfile gap when dependencies lack a governing lockfile', async () => {
    writeFileSync(
      join(projDir, 'package.json'),
      JSON.stringify({ name: 'demo', dependencies: { lodash: '4.17.11' } }),
    );

    const res = await scanCommand.action!(makeCtx());
    expect(execSyncMock).not.toHaveBeenCalled();
    expect(res?.success).toBe(false);
    const doc = JSON.parse(stdout);
    expect(doc.coverage.complete).toBe(false);
    expect(doc.coverage.gaps).toContain('dependencies: not audited (no lockfile)');
  });

  it('reports coverage.complete true and exits 0 for a package.json with no dependencies', async () => {
    writeFileSync(join(projDir, 'package.json'), JSON.stringify({ name: 'a', version: '1.0.0' }));

    const res = await scanCommand.action!(makeCtx());
    expect(execSyncMock).not.toHaveBeenCalled();
    expect(res?.success).toBe(true);
    const doc = JSON.parse(stdout);
    expect(doc.coverage.complete).toBe(true);
    expect(doc.coverage.gaps).toEqual([]);
  });
});
