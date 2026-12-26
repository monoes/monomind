import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CLI } from '../cli-app.js';
import { verifyCommand } from '../commands/mcp-diagnostics.js';
import { copySkills } from '../init/copy-assets.js';
import type { InitOptions, InitResult } from '../init/types.js';
import { output } from '../output.js';
import * as promptMod from '../prompt.js';
import type { CommandContext } from '../types.js';

const CLI_BIN = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'bin', 'cli.js');
const PKG_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

function freshResult(): InitResult {
  return {
    success: true,
    platform: {} as InitResult['platform'],
    created: { directories: [], files: [] },
    updated: [],
    skipped: [],
    removed: [],
    errors: [],
    summary: { skillsCount: 0, commandsCount: 0, agentsCount: 0, hooksEnabled: 0 },
  };
}

function countDirs(dir: string): number {
  if (!existsSync(dir)) return 0;
  return readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).length;
}

describe('init piped stdin/stdout, mcp verify, and per-target skills', () => {
  let root: string;
  let proj: string;
  let home: string;
  let originalCwd: string;

  beforeEach(() => {
    originalCwd = process.cwd();
    root = mkdtempSync(join(realpathSync(tmpdir()), 'mm-init-verify-'));
    proj = join(root, 'proj');
    home = join(root, 'home');
    mkdirSync(proj, { recursive: true });
    mkdirSync(home, { recursive: true });
    vi.stubEnv('HOME', home);
    vi.stubEnv('CLAUDE_CONFIG_DIR', join(home, '.claude'));
    vi.stubEnv('XDG_CONFIG_HOME', join(home, '.config'));
    vi.stubEnv('XDG_CACHE_HOME', join(home, '.cache'));
    vi.stubEnv('XDG_DATA_HOME', join(home, '.local', 'share'));
    vi.stubEnv('MONOMIND_HOME', join(home, '.monomind'));
    vi.stubEnv('MONOMIND_GLOBAL_BRAIN_DIR', join(home, 'global-brain'));
    process.chdir(proj);
  });

  afterEach(() => {
    process.chdir(originalCwd);
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it('CLI keeps interactive=stdin.isTTY so destructive commands still prompt when stdout is piped', () => {
    const origIn = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
    const origOut = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
    try {
      Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
      Object.defineProperty(process.stdout, 'isTTY', { value: false, configurable: true });
      const cli = new CLI();
      expect((cli as unknown as { interactive: boolean }).interactive).toBe(true);
    } finally {
      if (origIn) Object.defineProperty(process.stdin, 'isTTY', origIn);
      if (origOut) Object.defineProperty(process.stdout, 'isTTY', origOut);
    }
  });

  it('initAction does not call confirm() when stdin is a TTY but stdout is piped', async () => {
    // Seed an already-initialized project (.monomind/config.yaml) so initAction
    // reaches the reinitialize confirmation gate. CI=true would count as --yes.
    vi.stubEnv('CI', '');
    mkdirSync(join(proj, '.monomind'), { recursive: true });
    writeFileSync(join(proj, '.monomind', 'config.yaml'), 'version: 1\n');

    const origOut = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
    const confirmSpy = vi.spyOn(promptMod, 'confirm').mockImplementation(async () => {
      throw new Error('init must not prompt when stdout is not a TTY');
    });
    try {
      Object.defineProperty(process.stdout, 'isTTY', { value: false, configurable: true });
      await import('../commands/init.js');
      const { initAction } = await import('../commands/init-action.js');
      const res = await initAction({
        args: [],
        flags: {
          _: [],
          target: 'codex',
          'no-watch': true,
          'no-install': true,
          'no-start-all': true,
          offline: true,
        },
        cwd: proj,
        interactive: true,
      } as CommandContext);
      expect(confirmSpy).not.toHaveBeenCalled();
      expect(res.exitCode).toBe(1);
    } finally {
      confirmSpy.mockRestore();
      if (origOut) Object.defineProperty(process.stdout, 'isTTY', origOut);
    }
  }, 30000);

  it('mcp verify passes on a valid .mcp.json project even when claude mcp list does not list monomind', async () => {
    const fakeBin = join(root, 'bin');
    mkdirSync(fakeBin, { recursive: true });
    writeFileSync(join(fakeBin, 'claude'), '#!/bin/sh\necho "No MCP servers configured"\n');
    chmodSync(join(fakeBin, 'claude'), 0o755);
    vi.stubEnv('PATH', `${fakeBin}:${process.env.PATH ?? ''}`);

    writeFileSync(
      join(proj, '.mcp.json'),
      JSON.stringify({ mcpServers: { monomind: { command: 'npx', args: ['-y', 'monomind'] } } }),
    );

    const lines: string[] = [];
    const spy = vi.spyOn(output, 'writeln').mockImplementation((t?: string) => {
      lines.push(t ?? '');
    });
    try {
      const res = await verifyCommand.action?.({
        args: [],
        flags: { _: [] },
        cwd: proj,
        interactive: false,
      } as CommandContext);
      expect(res?.success).toBe(true);
      expect(res?.exitCode).toBe(0);
    } finally {
      spy.mockRestore();
    }
    expect(lines.join('\n')).toContain('.mcp.json');
  });

  it('mcp verify passes on a valid .codex/config.toml project', async () => {
    const fakeBin = join(root, 'bin');
    mkdirSync(fakeBin, { recursive: true });
    writeFileSync(join(fakeBin, 'claude'), '#!/bin/sh\necho ""\n');
    chmodSync(join(fakeBin, 'claude'), 0o755);
    vi.stubEnv('PATH', `${fakeBin}:${process.env.PATH ?? ''}`);

    mkdirSync(join(proj, '.codex'), { recursive: true });
    writeFileSync(
      join(proj, '.codex', 'config.toml'),
      '[mcp_servers.monomind]\ncommand = "npx"\nargs = ["-y", "monomind", "mcp", "start"]\n',
    );

    const res = await verifyCommand.action?.({
      args: [],
      flags: { _: [] },
      cwd: proj,
      interactive: false,
    } as CommandContext);
    expect(res?.success).toBe(true);
    expect(res?.exitCode).toBe(0);
  });

  it('every --target value installs the expected skills and skips .claude/skills only where safe', async () => {
    await import('../commands/init.js');
    const { resolveInitOptions } = await import('../init/resolve-options.js');
    const { writeKimiTree } = await import('../init/write-kimicode.js');
    const { writeOpencodeTree } = await import('../init/write-opencode.js');
    const runTarget = async (target: string) => {
      const dir = join(root, `target-${target}`);
      mkdirSync(dir, { recursive: true });
      const resolved = await resolveInitOptions(
        { args: [], flags: { _: [], target }, cwd: dir, interactive: false } as CommandContext,
        dir,
      );
      expect(resolved.ok).toBe(true);
      if (!resolved.ok) throw new Error(resolved.message);
      const opts: InitOptions = { ...resolved.options, sourceBaseDir: PKG_ROOT };
      const res = freshResult();
      await copySkills(dir, opts, res);
      if (opts.components.opencode) writeOpencodeTree(dir, opts, res);
      if (opts.components.kimicode) writeKimiTree(dir, opts, res);
      return { dir, res };
    };

    const baseline = await runTarget('claude');
    const expectedCount = countDirs(join(baseline.dir, '.claude', 'skills'));
    expect(expectedCount).toBeGreaterThan(0);

    // Codex & Antigravity skip .claude/skills and still install all skills in their native dirs
    const codex = await runTarget('codex');
    expect(existsSync(join(codex.dir, '.claude', 'skills'))).toBe(false);
    expect(countDirs(join(codex.dir, '.agents', 'skills'))).toBe(expectedCount);

    const agy = await runTarget('antigravity');
    expect(existsSync(join(agy.dir, '.claude', 'skills'))).toBe(false);
    expect(countDirs(join(agy.dir, '.gemini', 'skills'))).toBe(expectedCount);

    // OpenCode & KimiCode still convert skills into their target dirs
    const oc = await runTarget('opencode');
    expect(countDirs(join(oc.dir, '.opencode', 'skills'))).toBeGreaterThan(0);

    const kimi = await runTarget('kimicode');
    expect(countDirs(join(kimi.dir, '.kimi-code', 'skills'))).toBeGreaterThan(0);

    // Opt-in targets (cline, qwen, crush) still receive all skills
    for (const t of ['cline', 'qwen', 'crush']) {
      const out = await runTarget(t);
      expect(countDirs(join(out.dir, '.claude', 'skills'))).toBe(expectedCount);
    }

    // Aider skips .claude/skills and writes .agents/skills
    const aider = await runTarget('aider');
    expect(existsSync(join(aider.dir, '.claude', 'skills'))).toBe(false);
    expect(countDirs(join(aider.dir, '.agents', 'skills'))).toBe(expectedCount);
  }, 30000);

  // reason: runs the CLI through POSIX shell pipes and /dev/null.
  it.skipIf(process.platform === 'win32')(
    'init exits cleanly without hanging with stdin piped, closed, and /dev/null in a temp HOME',
    () => {
      const baseEnv: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: home,
        CLAUDE_CONFIG_DIR: join(home, '.claude'),
        XDG_CONFIG_HOME: join(home, '.config'),
        XDG_CACHE_HOME: join(home, '.cache'),
        XDG_DATA_HOME: join(home, '.local', 'share'),
        MONOMIND_HOME: join(home, '.monomind'),
        MONOMIND_GLOBAL_BRAIN_DIR: join(home, 'global-brain'),
        MONOMIND_NO_AUTO_INSTALL: '1',
        MONOMIND_OFFLINE: '1',
      };
      delete baseEnv.CI;
      delete baseEnv.VITEST;

      // 1. Piped stdin (empty string) on a Codex-only target
      const projPiped = join(root, 'proj-piped');
      mkdirSync(projPiped, { recursive: true });
      writeFileSync(join(projPiped, 'README.md'), '# Demo\n');
      const piped = spawnSync(
        process.execPath,
        [CLI_BIN, 'init', '--target', 'codex', '--no-watch', '--no-install', '--no-start-all'],
        { cwd: projPiped, env: baseEnv, input: '', encoding: 'utf8', timeout: 25000 },
      );
      expect(piped.error).toBeUndefined();
      expect(piped.status, `stderr: ${piped.stderr}`).toBe(0);
      expect(piped.stdout).not.toContain('Ingest documents in this folder');
      expect(piped.stdout).not.toContain('Register the MCP server with Claude Code');
      expect(piped.stdout).toContain('Codex');
      expect(existsSync(join(projPiped, '.claude', 'skills'))).toBe(false);
      expect(existsSync(join(projPiped, '.claude', 'helpers'))).toBe(true);
      expect(existsSync(join(projPiped, '.agents', 'skills'))).toBe(true);

      // 2. Closed stdin ('ignore')
      const projClosed = join(root, 'proj-closed');
      mkdirSync(projClosed, { recursive: true });
      const closed = spawnSync(
        process.execPath,
        [CLI_BIN, 'init', '--target', 'claude', '--no-watch', '--no-install', '--no-start-all'],
        {
          cwd: projClosed,
          env: baseEnv,
          stdio: ['ignore', 'pipe', 'pipe'],
          encoding: 'utf8',
          timeout: 25000,
        },
      );
      expect(closed.error).toBeUndefined();
      expect(closed.status).toBe(0);
      expect(closed.stdout).not.toContain('Register the MCP server with Claude Code');

      // 3. /dev/null stdin
      const projNull = join(root, 'proj-null');
      mkdirSync(projNull, { recursive: true });
      const devNullFd = openSync('/dev/null', 'r');
      try {
        const fromNull = spawnSync(
          process.execPath,
          [CLI_BIN, 'init', '--target', 'claude', '--no-watch', '--no-install', '--no-start-all'],
          {
            cwd: projNull,
            env: baseEnv,
            stdio: [devNullFd, 'pipe', 'pipe'],
            encoding: 'utf8',
            timeout: 25000,
          },
        );
        expect(fromNull.error).toBeUndefined();
        expect(fromNull.status).toBe(0);
      } finally {
        closeSync(devNullFd);
      }
    },
    60000,
  );
});
