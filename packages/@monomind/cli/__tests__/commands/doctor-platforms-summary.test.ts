/**
 * `doctor -c platforms` and `platforms doctor` count a platform as managed only
 * when one of its own (non-shared-root) artifacts is managed — or, for a
 * platform whose only native project artifact is the shared `.agents/skills`
 * root, when the init manifest names it. Other platforms seeing only the shared
 * skill root are reported as `shared skills only`, not `managed`.
 */
import { realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from '../../src/__tests__/tmp-track.js';
import { doctorCommand } from '../../src/commands/doctor.js';
import { platformsCommand } from '../../src/commands/platforms.js';
import { executeInit } from '../../src/init/executor.js';
import { resolveInitOptions } from '../../src/init/resolve-options.js';
import { PLATFORM_IDS } from '../../src/platform-adapters/registry.js';
import type { CommandContext } from '../../src/types.js';

const scratch = (prefix: string) => realpathSync(mkdtempSync(join(tmpdir(), prefix)));

let home: string;
let dir: string;
let captured: string[];

const platformsDoctor = platformsCommand.subcommands!.find((s) => s.name === 'doctor')!;
const platformsUninstall = platformsCommand.subcommands!.find((s) => s.name === 'uninstall')!;

function ctx(flags: Record<string, unknown> = {}): CommandContext {
  return {
    args: [],
    flags: { _: [], ...flags } as CommandContext['flags'],
    cwd: dir,
    interactive: false,
  };
}

async function runInit(platforms: string): Promise<void> {
  const resolved = resolveInitOptions(ctx({ platforms, yes: true }), dir, () => []);
  if (!resolved.ok) throw new Error(resolved.message);
  const res = await executeInit({
    ...resolved.options,
    deferDoctor: true,
    initMemory: false,
    noRegister: true,
    components: { ...resolved.options.components, monograph: false },
  });
  if (!res.success) throw new Error(res.errors.join('; '));
}

beforeEach(() => {
  home = scratch('dp-home-');
  dir = scratch('dp-proj-');
  vi.stubEnv('HOME', home);
  vi.stubEnv('XDG_CONFIG_HOME', join(home, '.config'));
  vi.stubEnv('XDG_DATA_HOME', join(home, '.local', 'share'));
  vi.stubEnv('XDG_CACHE_HOME', join(home, '.cache'));
  vi.stubEnv('XDG_STATE_HOME', join(home, '.local', 'state'));
  captured = [];
  const capture = ((chunk: string | Uint8Array) => {
    captured.push(Buffer.isBuffer(chunk) ? chunk.toString() : String(chunk));
    return true;
  }) as typeof process.stdout.write;
  vi.spyOn(process.stdout, 'write').mockImplementation(capture);
  vi.spyOn(process.stderr, 'write').mockImplementation(capture as typeof process.stderr.write);
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function platformAdaptersMessage(): Promise<string> {
  captured = [];
  const res = await doctorCommand.action!(ctx({ component: 'platforms', offline: true }));
  const results = (res.data as { results: { name: string; message: string }[] }).results;
  const check = results.find((r) => r.name === 'Platform Adapters');
  expect(check).toBeDefined();
  return check!.message;
}

describe('Platform Adapters doctor summary', () => {
  it('names only claude on one line after fresh init --platforms claude', async () => {
    await runInit('claude');
    const msg = await platformAdaptersMessage();
    expect(msg).not.toContain('\n');
    expect(msg).toContain('claude');
    for (const id of PLATFORM_IDS.filter((p) => p !== 'claude')) {
      expect(msg).not.toMatch(new RegExp(`\\b${id}\\b`));
    }
  });

  it('names only cursor after fresh init --platforms cursor, and platforms doctor marks others shared skills only', async () => {
    await runInit('cursor');
    const msg = await platformAdaptersMessage();
    expect(msg).not.toContain('\n');
    expect(msg).toContain('cursor');
    for (const id of PLATFORM_IDS.filter((p) => p !== 'cursor')) {
      expect(msg).not.toMatch(new RegExp(`\\b${id}\\b`));
    }

    captured = [];
    await platformsDoctor.action!(ctx());
    const out = captured.join('');
    expect(out).toMatch(/^cursor \(Cursor\) \[[^\]]+\]: managed$/m);
    expect(out).toMatch(/^codex \(Codex\) \[[^\]]+\]: shared skills only$/m);
    expect(out).toMatch(/^antigravity \(Google Antigravity\) \[[^\]]+\]: shared skills only$/m);
    expect(out).toMatch(/^hermes \(Hermes\) \[[^\]]+\]: shared skills only$/m);
    expect(out).toMatch(/^claude \(Claude Code\) \[[^\]]+\]: not installed$/m);
    expect(out).toContain('1 managed (cursor)');
  });

  it('uses the init manifest platform list for a shared-root-only platform (antigravity)', async () => {
    await runInit('antigravity');
    const msg = await platformAdaptersMessage();
    expect(msg).not.toContain('\n');
    expect(msg).toContain('antigravity');
    expect(msg).not.toMatch(/\bhermes\b/);
    expect(msg).not.toMatch(/\bcursor\b/);
    expect(msg).not.toMatch(/\bcodex\b/);
  });

  it('drops an uninstalled shared-root platform from managed in doctor and platforms doctor', async () => {
    await runInit('cursor,hermes');
    expect(await platformAdaptersMessage()).toContain('managed: cursor, hermes');

    await platformsUninstall.action!(ctx({ platform: 'hermes' }));
    const afterUninstall = await platformAdaptersMessage();
    expect(afterUninstall).toContain('managed: cursor');
    expect(afterUninstall).not.toMatch(/\bhermes\b/);

    captured = [];
    await platformsDoctor.action!(ctx());
    const doctorOut = captured.join('');
    expect(doctorOut).toMatch(/^cursor \(Cursor\) \[[^\]]+\]: managed$/m);
    expect(doctorOut).toMatch(/^hermes \(Hermes\) \[[^\]]+\]: shared skills only$/m);
    expect(doctorOut).toContain('1 managed (cursor)');
  });

  it('includes legacy findings on the Platform Adapters line', async () => {
    await runInit('claude');
    writeFileSync(join(dir, 'CLAUDE.md'), '<!-- monomind:start -->\nlegacy\n<!-- monomind:end -->\n');
    const msg = await platformAdaptersMessage();
    expect(msg).not.toContain('\n');
    expect(msg).toContain('legacy');
    expect(msg).toContain('claude-bare-instruction-markers');
  });
});
