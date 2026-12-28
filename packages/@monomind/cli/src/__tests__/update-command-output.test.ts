import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const checkForUpdatesMock = vi.hoisted(() => vi.fn());
const executeMultipleUpdatesMock = vi.hoisted(() => vi.fn());
const getInstalledVersionMock = vi.hoisted(() => vi.fn(() => '1.0.0'));

vi.mock('../update/checker.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../update/checker.js')>()),
  checkForUpdates: checkForUpdatesMock,
  getInstalledVersion: getInstalledVersionMock,
}));

vi.mock('../update/executor.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../update/executor.js')>()),
  executeMultipleUpdates: executeMultipleUpdatesMock,
}));

vi.mock('../utils/offline.mjs', () => ({
  isOffline: () => false,
  offlineErrorMessage: (op: string) => `offline: ${op}`,
}));

const { default: updateCommand } = await import('../commands/update.js');
const { output } = await import('../output.js');

const checkCmd = updateCommand.subcommands!.find((c) => c.name === 'check')!;
const allCmd = updateCommand.subcommands!.find((c) => c.name === 'all')!;

describe('update command output text', () => {
  let lines: string[];
  let stdoutSpy: ReturnType<typeof vi.spyOn>;
  let stderrSpy: ReturnType<typeof vi.spyOn>;
  let logSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    lines = [];
    output.setVerbosity('normal');
    stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown) => {
      lines.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);
    stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: unknown) => {
      lines.push(String(chunk));
      return true;
    }) as typeof process.stderr.write);
    logSpy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      lines.push(`${args.map(String).join(' ')}\n`);
    });
    checkForUpdatesMock.mockReset();
    executeMultipleUpdatesMock.mockReset();
  });

  afterEach(() => {
    stdoutSpy.mockRestore();
    stderrSpy.mockRestore();
    logSpy.mockRestore();
  });

  it('does not claim updates apply automatically on next startup', async () => {
    checkForUpdatesMock.mockResolvedValue({
      skipped: false,
      results: [
        {
          package: 'monomind',
          currentVersion: '1.0.0',
          latestVersion: '1.0.1',
          updateType: 'patch',
          priority: 'normal',
          shouldAutoUpdate: true,
        },
      ],
    });

    await checkCmd.action!({ args: [], flags: { _: [] }, cwd: process.cwd(), interactive: false });

    const text = lines.join('');
    expect(text).not.toContain('automatically on next startup');
    expect(text).toContain('monomind update all');
  });

  it('prints the init upgrade hint after update all in an initialised repo', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'monomind-update-init-'));
    mkdirSync(join(dir, '.monomind'), { recursive: true });
    checkForUpdatesMock.mockResolvedValue({
      skipped: false,
      results: [
        {
          package: 'monomind',
          currentVersion: '1.0.0',
          latestVersion: '1.0.1',
          updateType: 'patch',
          priority: 'normal',
          shouldAutoUpdate: false,
        },
      ],
    });
    executeMultipleUpdatesMock.mockResolvedValue([
      { package: 'monomind', version: '1.0.1', success: true },
    ]);

    await allCmd.action!({ args: [], flags: { _: [] }, cwd: dir, interactive: false });

    const text = lines.join('');
    expect(text).toContain('monomind init upgrade --add-missing');
  });

  it('does not print the init upgrade hint in an uninitialised directory', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'monomind-update-plain-'));
    checkForUpdatesMock.mockResolvedValue({ skipped: false, results: [] });

    await allCmd.action!({ args: [], flags: { _: [] }, cwd: dir, interactive: false });

    const text = lines.join('');
    expect(text).not.toContain('monomind init upgrade --add-missing');
  });

  it('prints the init upgrade hint when MONOMIND_SETUP_DIR holds the project state', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'monomind-update-proj-'));
    const setupDir = mkdtempSync(join(tmpdir(), 'monomind-update-setup-'));
    mkdirSync(join(setupDir, '.monomind'), { recursive: true });
    vi.stubEnv('MONOMIND_SETUP_DIR', setupDir);
    vi.stubEnv('MONOMIND_SETUP_PROJECT', dir);
    try {
      checkForUpdatesMock.mockResolvedValue({ skipped: false, results: [] });
      await allCmd.action!({ args: [], flags: { _: [] }, cwd: dir, interactive: false });
      const text = lines.join('');
      expect(text).toContain('monomind init upgrade --add-missing');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('does not print the init upgrade hint when run from HOME with ~/.monomind', async () => {
    const fakeHome = mkdtempSync(join(tmpdir(), 'monomind-update-home-'));
    mkdirSync(join(fakeHome, '.monomind'), { recursive: true });
    vi.stubEnv('HOME', fakeHome);
    try {
      checkForUpdatesMock.mockResolvedValue({ skipped: false, results: [] });
      await allCmd.action!({ args: [], flags: { _: [] }, cwd: fakeHome, interactive: false });
      const text = lines.join('');
      expect(text).not.toContain('monomind init upgrade --add-missing');
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
