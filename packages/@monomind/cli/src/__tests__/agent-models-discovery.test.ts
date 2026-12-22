/**
 * #950: host-side `agent models --runtime claude` opts into user-installed
 * Claude Code (`allowUserInstall: !env.MONOMIND_ORG_ROLE`) and persists the
 * detected version in `latest-models.json`.
 */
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
import { listRuntimeModels } from '../orgrt/agent-models.js';
import { output } from '../output.js';

function fakeSdk(version: string) {
  return {
    claude_code: { used: `/home/op/.local/share/claude/versions/${version}`, version, skipped: [] },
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
  it('passes allowUserInstall: true on the host when MONOMIND_ORG_ROLE is unset', async () => {
    loadClaudeSdkMock.mockResolvedValue(fakeSdk('2.1.355'));
    const res = await listRuntimeModels('claude', { env: { PATH: '/usr/bin' } });
    expect(res.error).toBeUndefined();
    expect(res.claude_code?.version).toBe('2.1.355');
    expect(loadClaudeSdkMock).toHaveBeenCalledWith(expect.any(Object), {
      allowUserInstall: true,
    });
  });

  it('passes allowUserInstall: false inside an org role when MONOMIND_ORG_ROLE is set', async () => {
    loadClaudeSdkMock.mockResolvedValue(fakeSdk('2.1.332'));
    const res = await listRuntimeModels('claude', {
      env: { PATH: '/usr/bin', MONOMIND_ORG_ROLE: 'worker' },
    });
    expect(res.error).toBeUndefined();
    expect(loadClaudeSdkMock).toHaveBeenCalledWith(expect.any(Object), {
      allowUserInstall: false,
    });
  });

  it('modelsCommand passes detected claude_code.version to recordCatalog', async () => {
    loadClaudeSdkMock.mockResolvedValue(fakeSdk('2.1.355'));
    const printJson = vi.spyOn(output, 'printJson').mockImplementation(() => {});
    try {
      const r = await modelsCommand.action?.({
        args: [],
        flags: { runtime: 'claude', json: true },
      } as never);
      expect(r?.success).toBe(true);
      expect(recordCatalogMock).toHaveBeenCalledWith(
        'claude',
        expect.arrayContaining(['opus', 'claude-opus-5-6']),
        { version: '2.1.355' },
      );
    } finally {
      printJson.mockRestore();
    }
  });
});
