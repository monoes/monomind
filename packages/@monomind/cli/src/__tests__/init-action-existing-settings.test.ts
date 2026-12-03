/**
 * `init` counts .claude/settings.json as "already initialized" only when it
 * holds monomind content (a monomind-owned hook or a `monomind` key); plain
 * Claude Code settings are merged into without --force.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const executeInit = vi.hoisted(() => vi.fn());

vi.mock('../init/index.js', async () => {
  const { DEFAULT_INIT_OPTIONS } = await import('../init/types.js');
  return { DEFAULT_INIT_OPTIONS, executeInit };
});
vi.mock('../init/write-sample-org.js', () => ({ writeSampleOrg: vi.fn() }));
vi.mock('../init/init-post-steps.js', () => ({ runDoctorFix: vi.fn(async () => {}) }));
vi.mock('../routing/model-download.js', () => ({
  EMBEDDING_MODELS_SIZE_LABEL: '0 MB',
  downloadEmbeddingModels: vi.fn(),
  embeddingDownloadDecision: vi.fn(() => 'already-cached'),
  isEmbeddingModelCached: vi.fn(() => true),
}));

let dir: string;

function writeSettingsFile(settings: unknown): void {
  mkdirSync(join(dir, '.claude'), { recursive: true });
  writeFileSync(join(dir, '.claude', 'settings.json'), JSON.stringify(settings));
}

async function runInit() {
  const { initAction } = await import('../commands/init-action.js');
  return initAction({
    args: [],
    flags: { 'no-start-all': true, watch: false },
    cwd: dir,
    interactive: false,
  } as never);
}

beforeEach(() => {
  // init proceeds past an existing setup without asking when CI=true.
  vi.stubEnv('CI', '');
  dir = mkdtempSync(join(tmpdir(), 'init-existing-settings-'));
  executeInit.mockReset();
  executeInit.mockResolvedValue({
    success: true,
    created: { directories: [], files: [] },
    updated: [],
    skipped: [],
    removed: [],
    errors: [],
    summary: { skillsCount: 0, commandsCount: 0, agentsCount: 0, hooksEnabled: 0 },
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

describe('init with an existing .claude/settings.json', () => {
  it('proceeds without --force when the file has only user settings', async () => {
    writeSettingsFile({
      model: 'opus',
      permissions: { allow: ['Bash(ls)'] },
      hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo done' }] }] },
    });
    const res = await runInit();
    expect(res.exitCode).not.toBe(1);
    expect(executeInit).toHaveBeenCalledTimes(1);
  });

  it('still stops when the file has monomind hooks', async () => {
    writeSettingsFile({
      hooks: {
        Stop: [
          { hooks: [{ type: 'command', command: 'node .claude/helpers/hook-handler.cjs stop' }] },
        ],
      },
    });
    const res = await runInit();
    expect(res.exitCode).toBe(1);
    expect(executeInit).not.toHaveBeenCalled();
  });

  it('still stops when the file has a monomind key', async () => {
    writeSettingsFile({ monomind: { enabled: true } });
    const res = await runInit();
    expect(res.exitCode).toBe(1);
    expect(executeInit).not.toHaveBeenCalled();
  });
});
