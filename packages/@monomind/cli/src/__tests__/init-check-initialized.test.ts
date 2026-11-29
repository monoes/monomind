/**
 * `init check` uses init's own rule: .claude/settings.json counts as
 * initialized only when it holds monomind content.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initCommand } from '../commands/init.js';
import { output } from '../output.js';

// Through init.ts: init-subcommands.js alone hits an import cycle at load.
const checkCommand = initCommand.subcommands!.find((c) => c.name === 'check')!;
let dir: string;

function writeSettingsFile(settings: unknown): void {
  mkdirSync(join(dir, '.claude'), { recursive: true });
  writeFileSync(join(dir, '.claude', 'settings.json'), JSON.stringify(settings));
}

async function check() {
  const res = await checkCommand.action!({
    args: [],
    flags: { format: 'json' },
    cwd: dir,
    interactive: false,
  } as never);
  return (res as { data: { initialized: boolean; claude: boolean } }).data;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'init-check-'));
  vi.spyOn(output, 'printJson').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

describe('init check', () => {
  it('does not count a settings file with only user keys', async () => {
    writeSettingsFile({ model: 'opus', permissions: { allow: ['Bash(ls)'] } });
    const data = await check();
    expect(data.claude).toBe(false);
    expect(data.initialized).toBe(false);
  });

  it('counts a settings file with monomind hooks', async () => {
    writeSettingsFile({
      hooks: {
        Stop: [
          { hooks: [{ type: 'command', command: 'node .claude/helpers/hook-handler.cjs stop' }] },
        ],
      },
    });
    const data = await check();
    expect(data.claude).toBe(true);
    expect(data.initialized).toBe(true);
  });
});
