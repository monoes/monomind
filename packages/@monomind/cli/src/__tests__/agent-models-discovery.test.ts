/**
 * #950: host-side `agent models --runtime claude` opts into user-installed
 * Claude Code (`allowUserInstall: !env.MONOMIND_ORG_ROLE`) and persists the
 * detected version in `latest-models.json`.
 */
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const loadClaudeSdkMock = vi.fn();
const claudeCodeInfoMock = vi.fn();
const recordCatalogMock = vi.fn();

vi.mock('../orgrt/claude-sdk.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../orgrt/claude-sdk.js')>();
  return {
    ...actual,
    loadClaudeSdk: (...args: unknown[]) => loadClaudeSdkMock(...args),
    claudeCodeInfo: (...args: unknown[]) => claudeCodeInfoMock(...args),
    reportClaudeSkip: vi.fn(),
  };
});

vi.mock('../latest-models.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../latest-models.js')>();
  return {
    ...actual,
    recordCatalog: (...args: unknown[]) => recordCatalogMock(...args),
  };
});

import { modelsCommand } from '../commands/agent-models.js';
import { listRuntimeModels, runtimeBinaryVersion, runtimeModelIds } from '../orgrt/agent-models.js';
import { output } from '../output.js';

function fakeSdk(version: string) {
  return {
    claude_code: {
      used: `/home/user/.local/share/claude/versions/${version}`,
      version,
      skipped: [],
    },
    query: () => ({
      supportedModels: async () => [
        { value: 'opus', resolvedModel: 'claude-opus-5-6', displayName: 'Opus 5.6' },
      ],
      interrupt: async () => {},
    }),
  };
}

beforeEach(() => {
  loadClaudeSdkMock.mockReset();
  claudeCodeInfoMock.mockReset();
  recordCatalogMock.mockReset();
});

describe('agent-models live host-side Claude discovery (#950)', () => {
  it('defaults allowUserInstall to false so org daemons (runtimeModelIds) never trust $HOME claude', async () => {
    loadClaudeSdkMock.mockResolvedValue(fakeSdk('2.1.332'));
    await runtimeModelIds('claude', 1000);
    expect(loadClaudeSdkMock).toHaveBeenCalledWith(expect.any(Object), {
      allowUserInstall: false,
    });

    loadClaudeSdkMock.mockReset();
    loadClaudeSdkMock.mockResolvedValue(fakeSdk('2.1.332'));
    await listRuntimeModels('claude', { env: { PATH: '/usr/bin' } });
    expect(loadClaudeSdkMock).toHaveBeenCalledWith(expect.any(Object), {
      allowUserInstall: false,
    });
  });

  it('passes allowUserInstall: true on the host when explicitly opted in and no role marker is set', async () => {
    loadClaudeSdkMock.mockResolvedValue(fakeSdk('2.1.355'));
    const res = await listRuntimeModels('claude', {
      env: { PATH: '/usr/bin' },
      allowUserInstall: true,
    });
    expect(res.error).toBeUndefined();
    expect(res.claude_code?.version).toBe('2.1.355');
    expect(loadClaudeSdkMock).toHaveBeenCalledWith(expect.any(Object), {
      allowUserInstall: true,
    });
  });

  it('forces allowUserInstall: false under any role/agent context marker even when opted in', async () => {
    for (const marker of [
      'MONOMIND_ORG_ROLE',
      'MONOMIND_SDK_AGENT',
      'MONOMIND_AGENT_EXEC',
      'MONOMIND_CLINE_TURN',
      'MONOMIND_AIDER',
    ]) {
      loadClaudeSdkMock.mockReset();
      loadClaudeSdkMock.mockResolvedValue(fakeSdk('2.1.332'));
      const res = await listRuntimeModels('claude', {
        env: { PATH: '/usr/bin', [marker]: 'worker' },
        allowUserInstall: true,
      });
      expect(res.error, marker).toBeUndefined();
      expect(loadClaudeSdkMock, marker).toHaveBeenCalledWith(expect.any(Object), {
        allowUserInstall: false,
      });
    }
  });

  it('modelsCommand opts into allowUserInstall on the host and passes detected version to recordCatalog', async () => {
    loadClaudeSdkMock.mockResolvedValue(fakeSdk('2.1.355'));
    const printJson = vi.spyOn(output, 'printJson').mockImplementation(() => {});
    try {
      const r = await modelsCommand.action?.({
        args: [],
        flags: { runtime: 'claude', json: true },
      } as never);
      expect(r?.success).toBe(true);
      expect(loadClaudeSdkMock).toHaveBeenCalledWith(expect.any(Object), {
        allowUserInstall: true,
      });
      expect(recordCatalogMock).toHaveBeenCalledWith(
        'claude',
        expect.arrayContaining(['opus', 'claude-opus-5-6']),
        { version: '2.1.355' },
      );
    } finally {
      printJson.mockRestore();
    }
  });

  it('org-start-steps wires version detection into refreshLatestModels without enabling allowUserInstall', () => {
    const src = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), '..', 'orgrt', 'org-start-steps.ts'),
      'utf8',
    );
    const block = src.slice(
      src.indexOf('refreshLatestModels({'),
      src.indexOf('refreshLatestModels({') + 400,
    );
    expect(block).toContain('version:');
    expect(block).not.toContain('allowUserInstall: true');
  });

  it('runtimeBinaryVersion detects codex package version, standalone binary upgrade, and missing binary', async () => {
    expect(await runtimeBinaryVersion('codex', { PATH: '' })).toBeUndefined();

    const dir = mkdtempSync(join(tmpdir(), 'mm-rt-ver-'));
    try {
      // Package-owned binary -> reads package.json version with no subprocesses
      const pkgBin = join(dir, 'pkg', 'bin', 'codex');
      mkdirSync(dirname(pkgBin), { recursive: true });
      writeFileSync(
        join(dir, 'pkg', 'package.json'),
        JSON.stringify({ name: 'codex', version: '0.9.1', bin: { codex: './bin/codex' } }),
      );
      writeFileSync(pkgBin, '#!/bin/sh\n');
      chmodSync(pkgBin, 0o755);
      expect(await runtimeBinaryVersion('codex', { PATH: '', CODEX_CLI_BIN: pkgBin })).toBe(
        '0.9.1',
      );

      // Standalone binary -> stat fingerprint changes when upgraded
      const solo = join(dir, 'agy');
      writeFileSync(solo, 'v1');
      chmodSync(solo, 0o755);
      const before = await runtimeBinaryVersion('antigravity', {
        PATH: '',
        ANTIGRAVITY_CLI_BIN: solo,
      });
      expect(before).toMatch(/^bin:\d+:\d+$/);
      writeFileSync(solo, 'v2-longer-binary');
      const after = await runtimeBinaryVersion('antigravity', {
        PATH: '',
        ANTIGRAVITY_CLI_BIN: solo,
      });
      expect(after).toMatch(/^bin:\d+:\d+$/);
      expect(after).not.toBe(before);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
