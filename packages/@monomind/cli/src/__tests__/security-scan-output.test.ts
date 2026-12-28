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

  it('audits a dependency-free pnpm workspace root and parses unindented and multiline pnpm-workspace.yaml', async () => {
    writeFileSync(
      join(projDir, 'package.json'),
      JSON.stringify({ name: 'ws-root', private: true }),
    );
    writeFileSync(join(projDir, 'pnpm-workspace.yaml'), 'packages:\n- packages/*\n');

    // Without a lockfile, a dependency-free pnpm workspace root must report a gap, never clean.
    const noLockRes = await scanCommand.action!(makeCtx());
    expect(noLockRes?.success).toBe(false);
    expect(JSON.parse(stdout).coverage.gaps).toContain('dependencies: not audited (no lockfile)');

    // With pnpm-lock.yaml, scanning the workspace root audits the whole workspace.
    writeFileSync(join(projDir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');
    const memberDir = join(projDir, 'packages', 'member-a');
    mkdirSync(memberDir, { recursive: true });
    writeFileSync(
      join(memberDir, 'package.json'),
      JSON.stringify({ name: 'member-a', dependencies: { lodash: '4.17.11' } }),
    );

    stdout = '';
    execSyncMock.mockImplementationOnce(() => {
      const err = new Error('exit 1') as Error & { status: number; stdout: string };
      err.status = 1;
      err.stdout = JSON.stringify({
        advisories: {
          '1': { severity: 'high', title: 'Prototype Pollution', module_name: 'lodash' },
        },
      });
      throw err;
    });
    const rootRes = await scanCommand.action!(makeCtx());
    expect(execSyncMock).toHaveBeenCalledWith(
      'pnpm audit --json',
      expect.objectContaining({ cwd: projDir }),
    );
    expect(rootRes?.success).toBe(false);
    expect(JSON.parse(stdout).summary.high).toBe(1);

    // Member scan with unindented `packages:\n- packages/*` resolves the workspace lockfile.
    stdout = '';
    execSyncMock.mockClear();
    execSyncMock.mockReturnValueOnce(JSON.stringify({ advisories: {} }));
    process.chdir(memberDir);
    const memberRes = await scanCommand.action!(makeCtx());
    expect(execSyncMock).toHaveBeenCalledWith(
      'pnpm audit --json',
      expect.objectContaining({ cwd: projDir }),
    );
    expect(memberRes?.success).toBe(true);

    // Member scan with multiline `packages: [...]` resolves the workspace lockfile.
    writeFileSync(
      join(projDir, 'pnpm-workspace.yaml'),
      'packages: [\n  "packages/*",\n  \'apps/*\'\n]\n',
    );
    const appDir = join(projDir, 'apps', 'web');
    mkdirSync(appDir, { recursive: true });
    writeFileSync(
      join(appDir, 'package.json'),
      JSON.stringify({ name: 'web', dependencies: { lodash: '4.17.21' } }),
    );
    stdout = '';
    execSyncMock.mockClear();
    execSyncMock.mockReturnValueOnce(JSON.stringify({ advisories: {} }));
    process.chdir(appDir);
    const appRes = await scanCommand.action!(makeCtx());
    expect(execSyncMock).toHaveBeenCalledWith(
      'pnpm audit --json',
      expect.objectContaining({ cwd: projDir }),
    );
    expect(appRes?.success).toBe(true);
  });

  it('reports a coverage gap and never returns clean when pnpm-workspace.yaml cannot be read or understood', async () => {
    writeFileSync(
      join(projDir, 'package.json'),
      JSON.stringify({ name: 'ws-root', private: true }),
    );
    writeFileSync(join(projDir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');
    const memberDir = join(projDir, 'packages', 'app');
    mkdirSync(memberDir, { recursive: true });
    writeFileSync(
      join(memberDir, 'package.json'),
      JSON.stringify({ name: 'app', dependencies: { lodash: '4.17.11' } }),
    );

    // 1. Malformed YAML at dependency-free root and from member
    writeFileSync(join(projDir, 'pnpm-workspace.yaml'), "packages: [\n  'packages/*'\n");
    const badRoot = await scanCommand.action!(makeCtx());
    expect(badRoot?.success).toBe(false);
    const badRootDoc = JSON.parse(stdout);
    expect(badRootDoc.coverage.complete).toBe(false);
    expect(badRootDoc.coverage.gaps).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/dependencies: not audited.*pnpm-workspace\.yaml/i),
      ]),
    );

    stdout = '';
    process.chdir(memberDir);
    const badMember = await scanCommand.action!(makeCtx());
    expect(badMember?.success).toBe(false);
    expect(JSON.parse(stdout).coverage.gaps).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/dependencies: not audited.*pnpm-workspace\.yaml/i),
      ]),
    );

    // 2. Non-array `packages` field at dependency-free root
    process.chdir(projDir);
    stdout = '';
    writeFileSync(join(projDir, 'pnpm-workspace.yaml'), 'packages: packages/*\n');
    const wrongShape = await scanCommand.action!(makeCtx());
    expect(wrongShape?.success).toBe(false);
    expect(JSON.parse(stdout).coverage.gaps).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/dependencies: not audited.*pnpm-workspace\.yaml/i),
      ]),
    );

    // 3. Unreadable pnpm-workspace.yaml (directory -> EISDIR) at dependency-free root and from member
    rmSync(join(projDir, 'pnpm-workspace.yaml'));
    mkdirSync(join(projDir, 'pnpm-workspace.yaml'));
    stdout = '';
    const unreadRoot = await scanCommand.action!(makeCtx());
    expect(unreadRoot?.success).toBe(false);
    expect(JSON.parse(stdout).coverage.gaps).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/dependencies: not audited.*pnpm-workspace\.yaml/i),
      ]),
    );

    stdout = '';
    process.chdir(memberDir);
    const unreadMember = await scanCommand.action!(makeCtx());
    expect(unreadMember?.success).toBe(false);
    expect(JSON.parse(stdout).coverage.gaps).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/dependencies: not audited.*pnpm-workspace\.yaml/i),
      ]),
    );
  });
});
