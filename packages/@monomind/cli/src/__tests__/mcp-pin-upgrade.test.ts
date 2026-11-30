/**
 * The `.mcp.json` pin monomind generated follows the CLI on `init upgrade`,
 * a re-run of `init` and `doctor --fix`; a floating, custom or user-chosen
 * entry is never rewritten, and doctor warns about a mismatch.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { doctorCommand } from '../commands/doctor.js';
import { checkMcpPins } from '../commands/doctor-mcp-pin-checks.js';
import { VERSION } from '../index.js';
import { executeInit } from '../init/executor.js';
import { runDoctorFix } from '../init/init-post-steps.js';
import { repinMcpConfig } from '../init/mcp-pin.js';
import { DEFAULT_INIT_OPTIONS, type InitResult } from '../init/types.js';
import { executeUpgrade } from '../init/upgrade.js';
import { mcpServerEntry } from '../platform-adapters/renderers/mcp.js';

const OLD = '0.0.1';
const generated = (pin: string, os: NodeJS.Platform = 'linux') =>
  mcpServerEntry('claude', { npm_config_update_notifier: 'false' }, os, pin);
const other = { command: 'my-server-bin', args: ['--x', `--package=@monoes/monomindcli@${OLD}`] };

let dir: string;
const file = () => join(dir, '.mcp.json');
const write = (monomind: unknown) =>
  writeFileSync(file(), JSON.stringify({ mcpServers: { monomind, other }, extra: 1 }, null, 2));
const read = () => JSON.parse(readFileSync(file(), 'utf8'));
const pinOf = () => read().mcpServers.monomind.args.join(' ');
const options = () => ({
  ...DEFAULT_INIT_OPTIONS,
  targetDir: dir,
  deferDoctor: true,
  initMemory: false,
});

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mm-mcp-pin-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('a generated pin', () => {
  it('moves on init upgrade, keeping env, other servers and keys', async () => {
    const entry = generated(OLD);
    write({ ...entry, env: { MINE: '1' } });
    const result = await executeUpgrade(dir);
    expect(pinOf()).toContain(`--package=@monoes/monomindcli@${VERSION} monomind mcp start`);
    expect(read().mcpServers.monomind.env).toEqual({ MINE: '1' });
    expect(read().mcpServers.other).toEqual(other);
    expect(read().extra).toBe(1);
    expect(result.updated.join('\n')).toContain(`.mcp.json`);
    expect(result.updated.join('\n')).toContain(OLD);
  });

  it('moves in the Windows form too', () => {
    write(generated(OLD, 'win32'));
    expect(repinMcpConfig(dir)).toMatchObject({ status: 'repinned', from: OLD, to: VERSION });
    expect(read().mcpServers.monomind.command).toBe('cmd');
    expect(pinOf()).toContain(`@${VERSION}`);
  });

  it('moves on a re-run of init, but not with --if-missing', async () => {
    write(generated(OLD));
    await executeInit({ ...options(), ifMissing: true });
    expect(pinOf()).toContain(`@${OLD}`);
    const result = await executeInit(options());
    expect(pinOf()).toContain(`@${VERSION}`);
    expect(result.updated.join('\n')).toContain('.mcp.json');
  });

  it('is not moved to this release by an init that was given another --pin', async () => {
    for (const pin of ['latest', '0.0.2']) {
      write(generated(OLD));
      await executeInit({ ...options(), mcp: { ...options().mcp, pin, userPin: true } });
      expect(pinOf(), pin).toContain(`@${OLD}`);
    }
  });

  it('is said when a re-run of init moves it', async () => {
    write(generated(OLD));
    const result = await executeInit(options());
    expect(result.warnings?.join('\n')).toContain(`${OLD} -> ${VERSION}`);
  });

  it('is left to init itself: its doctor pass does not move it', async () => {
    const action = vi.spyOn(doctorCommand, 'action').mockResolvedValue({ success: true });
    try {
      await runDoctorFix(dir, (await executeInit(options())) as InitResult, false, true);
      expect(action.mock.calls[0][0].flags.keepMcpPin).toBe(true);
    } finally {
      action.mockRestore();
    }
  });

  it('never moves backwards', () => {
    write(generated('999.0.0'));
    expect(repinMcpConfig(dir)).toMatchObject({ status: 'kept' });
    expect(pinOf()).toContain('@999.0.0');
  });
});

describe('an entry monomind did not generate as it stands', () => {
  const custom = {
    ...generated(OLD),
    args: [...(generated(OLD).args as string[]), '--tools', 'x'],
  };
  const wrapper = { command: 'sh', args: ['-c', `npx monomind@${OLD} mcp start`] };

  it.each([
    ['latest', generated('latest')],
    ['extra arguments', custom],
    ['a custom command', wrapper],
  ])('is left alone: %s', async (_name, entry) => {
    write(entry);
    const before = readFileSync(file(), 'utf8');
    await executeUpgrade(dir);
    expect(readFileSync(file(), 'utf8')).toBe(before);
  });

  it('includes a version the user chose with init --pin', async () => {
    await executeInit({ ...options(), mcp: { ...options().mcp, pin: OLD, userPin: true } });
    expect(pinOf()).toContain(`@${OLD}`);
    const result = await executeUpgrade(dir);
    expect(pinOf()).toContain(`@${OLD}`);
    expect(result.warnings?.join('\n')).toContain(OLD);
  });
});

describe('doctor', () => {
  it('warns on a mismatch and names the fix', async () => {
    write(generated(OLD));
    const [check] = await checkMcpPins(dir);
    expect(check).toMatchObject({ name: 'MCP Pin', status: 'warn', fixSafety: 'auto' });
    expect(check.message).toContain(OLD);
    expect(check.message).toContain(VERSION);
    expect(check.fix).toContain('monomind doctor --fix');
  });

  it('warns without offering to rewrite a custom command', async () => {
    write({ command: 'sh', args: ['-c', `npx monomind@${OLD} mcp start`] });
    const [check] = await checkMcpPins(dir);
    expect(check).toMatchObject({ status: 'warn', fixSafety: 'manual' });
  });

  it('says nothing for a current or floating pin, or without .mcp.json', async () => {
    expect(await checkMcpPins(dir)).toEqual([]);
    mkdirSync(dir, { recursive: true });
    for (const entry of [generated(VERSION), generated('latest')]) {
      write(entry);
      expect(await checkMcpPins(dir)).toEqual([]);
    }
  });
});
