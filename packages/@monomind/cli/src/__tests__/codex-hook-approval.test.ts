import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import '../init/executor.js';
import { output } from '../output.js';
import type { CommandContext } from '../types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..', '..', '..');

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeCtx(cwd: string, flags: Record<string, unknown>): CommandContext {
  return {
    args: [],
    flags,
    rawArgs: [],
    cwd,
    interactive: false,
    output,
  } as unknown as CommandContext;
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('Codex hook approval guidance (USE-19)', () => {
  it('initAction --target codex tells the user to open Codex and run /hooks', async () => {
    vi.stubEnv('MONOMIND_OFFLINE', '1');
    const dir = makeTempDir('monomind-codex-init-');
    const lines: string[] = [];
    vi.spyOn(output, 'writeln').mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(' '));
    });
    vi.spyOn(output, 'printInfo').mockImplementation((msg: string) => {
      lines.push(msg);
    });
    vi.spyOn(output, 'printBox').mockImplementation((msg: string) => {
      lines.push(msg);
    });

    const { initAction } = await import('../commands/init-action.js');
    const res = await initAction(
      makeCtx(dir, {
        target: 'codex',
        yes: true,
        'no-start-all': true,
        'no-graph': true,
        'no-watch': true,
        'no-memory': true,
        'no-install': true,
      }),
    );

    expect(res.success).toBe(true);
    const printed = lines.join('\n');
    expect(printed).toContain('/hooks');
    expect(printed).toMatch(/review and trust the monomind hooks/i);
    expect(printed).not.toContain('--dangerously-bypass-hook-trust');
  });

  it('init upgrade prints the /hooks notice when Codex hook commands change, and omits it when unchanged', async () => {
    const dir = makeTempDir('monomind-codex-upgrade-');
    fs.mkdirSync(path.join(dir, '.codex'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, '.codex', 'config.toml'),
      [
        '[features]',
        'hooks = true',
        '',
        '[[hooks.PreToolUse]]',
        'matcher = ".*"',
        'command = "node .codex/hooks/monomind-hook.cjs"',
        '',
      ].join('\n'),
      'utf8',
    );

    const firstLines: string[] = [];
    vi.spyOn(output, 'writeln').mockImplementation((...args: unknown[]) => {
      firstLines.push(args.map(String).join(' '));
    });
    vi.spyOn(output, 'printInfo').mockImplementation((msg: string) => {
      firstLines.push(msg);
    });
    vi.spyOn(output, 'printWarning').mockImplementation((msg: string) => {
      firstLines.push(msg);
    });
    vi.spyOn(output, 'printBox').mockImplementation((msg: string) => {
      firstLines.push(msg);
    });
    vi.spyOn(output, 'printSuccess').mockImplementation((msg: string) => {
      firstLines.push(msg);
    });

    const { upgradeCommand } = await import('../commands/init-upgrade.js');
    const first = await upgradeCommand.action!(makeCtx(dir, {}));
    expect(first?.success).toBe(true);
    const firstPrinted = firstLines.join('\n');
    expect(firstPrinted).toContain('/hooks');
    expect(firstPrinted).toMatch(/review and trust the monomind hooks/i);

    // Running upgrade again with already-current hook commands does not repeat the /hooks notice.
    firstLines.length = 0;
    const second = await upgradeCommand.action!(makeCtx(dir, {}));
    expect(second?.success).toBe(true);
    expect(firstLines.join('\n')).not.toContain('/hooks');
  });

  it('doc/concepts/codex.md tells users to run /hooks to review and trust the monomind hooks', () => {
    const doc = fs.readFileSync(path.join(REPO_ROOT, 'doc', 'concepts', 'codex.md'), 'utf8');
    expect(doc).toContain('/hooks');
    expect(doc).toMatch(/review and trust the monomind hooks/i);
  });
});
