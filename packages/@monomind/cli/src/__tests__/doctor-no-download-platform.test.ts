import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { loadLocalEmbedderSpy, observedSetupScope } = vi.hoisted(() => ({
  loadLocalEmbedderSpy: vi.fn(async () => {
    throw new Error('loadLocalEmbedder invoked');
  }),
  observedSetupScope: { value: false },
}));

vi.mock('../memory/local-embedder.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../memory/local-embedder.js')>();
  return {
    ...actual,
    loadLocalEmbedder: loadLocalEmbedderSpy,
  };
});

vi.mock('../commands/doctor-env-checks.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../commands/doctor-env-checks.js')>();
  const { isInSetupScope } = await import('../utils/transformers-loader.js');
  return {
    ...actual,
    checkNodeVersion: async (...args: Parameters<typeof actual.checkNodeVersion>) => {
      observedSetupScope.value = isInSetupScope();
      return actual.checkNodeVersion(...args);
    },
  };
});

import { doctorCommand } from '../commands/doctor.js';
import { checkEmbeddingCoverage } from '../commands/doctor-embedding-checks.js';
import { checkBuildTools, type HealthCheck } from '../commands/doctor-env-checks.js';
import { checkMemoryKgIndex } from '../commands/doctor-kg-index-checks.js';
import { extractServerExec } from '../commands/doctor-mcp-parse.js';
import { checkMemoryKnowledgeGraph } from '../commands/doctor-memory-checks.js';
import { checkMcpServers } from '../commands/doctor-project-checks.js';
import { readInitManifest, recordInitMode } from '../init/init-manifest.js';
import {
  bridgeCountEntries,
  bridgeGetBackendStats,
  bridgeStoreEntry,
  shutdownBridge,
} from '../memory/memory-bridge.js';
import type { CommandContext, CommandResult } from '../types.js';

function makeCtx(cwd: string, flags: Record<string, unknown> = {}): CommandContext {
  return {
    args: [],
    flags: { _: [], offline: true, ...flags },
    cwd,
    interactive: false,
  };
}

function getResults(res: CommandResult | undefined): HealthCheck[] {
  return ((res?.data as { results?: HealthCheck[] })?.results ?? []) as HealthCheck[];
}

describe('doctor: no unasked downloads, platform-aware checks, MCP parsing, manifest & embedder', () => {
  let root: string;
  let proj: string;
  let home: string;
  let originalCwd: string;

  beforeEach(() => {
    loadLocalEmbedderSpy.mockClear();
    observedSetupScope.value = false;
    originalCwd = process.cwd();
    root = mkdtempSync(join(realpathSync(tmpdir()), 'mm-doctor-nodl-'));
    proj = join(root, 'proj');
    home = join(root, 'home');
    mkdirSync(join(proj, '.monomind'), { recursive: true });
    mkdirSync(home, { recursive: true });
    vi.stubEnv('HOME', home);
    vi.stubEnv('CLAUDE_CONFIG_DIR', join(home, '.claude'));
    vi.stubEnv('XDG_CONFIG_HOME', join(home, '.config'));
    vi.stubEnv('XDG_CACHE_HOME', join(home, '.cache'));
    vi.stubEnv('XDG_DATA_HOME', join(home, '.local', 'share'));
    vi.stubEnv('MONOMIND_HOME', join(home, '.monomind'));
    vi.stubEnv('MONOMIND_GLOBAL_BRAIN_DIR', join(home, 'global-brain'));
    vi.stubEnv('MONOMIND_CWD', proj);
    vi.stubEnv('MONOMIND_NO_LOCAL_EMBEDDINGS', '');
    vi.stubEnv('MONOMIND_NO_AUTO_INSTALL', '');
    process.chdir(proj);
  });

  afterEach(async () => {
    await shutdownBridge();
    process.chdir(originalCwd);
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it('read-only bridge opens and doctor memory checks never invoke loadLocalEmbedder', async () => {
    await bridgeGetBackendStats();
    await bridgeCountEntries('default');
    await checkEmbeddingCoverage();
    await checkMemoryKgIndex({ cwd: proj });
    await checkMemoryKnowledgeGraph();
    expect(loadLocalEmbedderSpy).not.toHaveBeenCalled();
  });

  it('concurrent and subsequent store still loads the embedder despite read-only open', async () => {
    // Concurrent read-only count + write store must not share a no-embedder promise
    await Promise.all([
      bridgeCountEntries('default'),
      bridgeStoreEntry({ key: 'race-k', value: 'race-v', generateEmbeddingFlag: true }),
    ]);
    expect(loadLocalEmbedderSpy).toHaveBeenCalledTimes(1);

    await shutdownBridge();
    loadLocalEmbedderSpy.mockClear();

    // Sequential read-only count followed by store must still load the embedder
    await bridgeCountEntries('default');
    expect(loadLocalEmbedderSpy).not.toHaveBeenCalled();
    await bridgeStoreEntry({ key: 'seq-k', value: 'seq-v', generateEmbeddingFlag: true });
    expect(loadLocalEmbedderSpy).toHaveBeenCalledTimes(1);
  });

  it('runs doctor checks inside withoutRuntimeInstall() setup scope', async () => {
    const res = await doctorCommand.action?.(makeCtx(proj, { component: 'node' }));
    expect(res?.success).toBe(true);
    expect(observedSetupScope.value).toBe(true);
  });

  it('skips Claude-only checks on a Codex-only project and reads .codex/config.toml for MCP', async () => {
    mkdirSync(join(proj, '.codex'), { recursive: true });
    writeFileSync(
      join(proj, '.codex', 'config.toml'),
      '[mcp_servers.monomind] # trailing comment\ncommand = "npx"\nargs = ["-y", "monomind", "mcp", "start"]\n\n[mcp_servers.monomind.env]\nFOO = "bar"\n',
    );
    recordInitMode(proj, { platforms: ['codex'], asPlugin: false });

    const mcp = await checkMcpServers();
    expect(mcp.status).toBe('pass');
    expect(mcp.message).toBe('1 servers (monomind configured)');

    const res = await doctorCommand.action?.(makeCtx(proj, { skipMachineChecks: true }));
    const names = getResults(res).map((r) => r.name);
    expect(names).not.toContain('Claude Code CLI');
    expect(names).not.toContain('Claude runtime');
    expect(names).not.toContain('Guidance Gates');
    expect(names).not.toContain('Hook Settings');
    expect(names).not.toContain('Agent Registry');
  }, 30000);

  it('handles JSONC opencode.json, array commands, environment, pins, enabled=false, remote, and fallback precedence', async () => {
    // 1. Unrelated opencode.json must not hide monomind in user scope
    mkdirSync(join(home, '.claude'), { recursive: true });
    writeFileSync(
      join(home, '.claude', '.claude.json'),
      JSON.stringify({ mcpServers: { monomind: { command: 'npx', args: ['-y', 'monomind'] } } }),
    );
    writeFileSync(join(proj, 'opencode.json'), '{"theme":"dark"}\n');
    expect((await checkMcpServers()).status).toBe('pass');
    rmSync(join(home, '.claude', '.claude.json'), { force: true });

    // 2. JSONC opencode.json with comments, trailing comma, array command, environment
    writeFileSync(
      join(proj, 'opencode.json'),
      `{\n  // comment\n  "mcp": {\n    "monomind": {\n      "type": "local",\n      "command": ["npx", "-y", "monomind@2.1.0", "mcp", "start"],\n      "environment": { "A": "1" },\n    },\n  }\n}\n`,
    );
    const pinned = await checkMcpServers();
    expect(pinned.status).toBe('warn');
    expect(pinned.message).toContain('pinned to 2.1.0');
    expect(
      extractServerExec({
        command: ['npx', 'monomind'],
        environment: { A: '1' },
      }),
    ).toMatchObject({ command: 'npx', args: ['monomind'], env: { A: '1' } });

    // 3. OpenCode array command pointing to nonexistent binary fails probe (not unprobed pass)
    writeFileSync(
      join(proj, 'opencode.json'),
      JSON.stringify({ mcp: { monomind: { type: 'local', command: ['/nonexistent-mm-bin'] } } }),
    );
    const badProbe = await checkMcpServers({ probe: true, timeoutMs: 2000 });
    expect(badProbe.status).toBe('fail');

    // 4. Disabled entry does not pass
    writeFileSync(
      join(proj, 'opencode.json'),
      JSON.stringify({
        mcp: { monomind: { type: 'local', command: ['npx', 'monomind'], enabled: false } },
      }),
    );
    expect((await checkMcpServers()).status).toBe('warn');

    // 5. Remote entry passes cleanly
    writeFileSync(
      join(proj, 'opencode.json'),
      JSON.stringify({ mcp: { monomind: { type: 'remote', url: 'https://example.com/mcp' } } }),
    );
    expect((await checkMcpServers({ probe: true })).status).toBe('pass');

    rmSync(join(proj, 'opencode.json'), { force: true });

    // 6. TOML single-quoted nonexistent command fails probe; enabled = false warns
    mkdirSync(join(proj, '.codex'), { recursive: true });
    writeFileSync(
      join(proj, '.codex', 'config.toml'),
      "[mcp_servers.monomind]\ncommand = '/nonexistent-mm-bin'\n",
    );
    expect((await checkMcpServers({ probe: true, timeoutMs: 2000 })).status).toBe('fail');

    writeFileSync(
      join(proj, '.codex', 'config.toml'),
      "[mcp_servers.monomind]\ncommand = 'npx'\nenabled = false\n",
    );
    expect((await checkMcpServers()).status).toBe('warn');
  });

  it('unions platforms on disk in manifest and updates asPlugin from most recent init', async () => {
    mkdirSync(join(proj, '.claude'), { recursive: true });
    writeFileSync(join(proj, '.claude', 'settings.json'), '{}');
    recordInitMode(proj, { platforms: ['claude'], asPlugin: true });
    expect(readInitManifest(proj)?.asPlugin).toBe(true);

    mkdirSync(join(proj, '.codex'), { recursive: true });
    writeFileSync(join(proj, '.codex', 'config.toml'), '[mcp_servers.monomind]\ncommand="npx"\n');
    recordInitMode(proj, { platforms: ['codex'], asPlugin: false });

    const manifest = readInitManifest(proj);
    expect(manifest?.platforms).toEqual(['claude', 'codex']);
    expect(manifest?.asPlugin).toBe(false);

    // Doctor still runs Claude checks because claude is in the union and asPlugin is false
    const res = await doctorCommand.action?.(makeCtx(proj, { skipMachineChecks: true }));
    const names = getResults(res).map((r) => r.name);
    expect(names).toContain('Guidance Gates');
    expect(names).toContain('Hook Settings');
  }, 30000);

  it('skips .claude asset checks when initialized with --as-plugin', async () => {
    recordInitMode(proj, { platforms: ['claude'], asPlugin: true });
    const res = await doctorCommand.action?.(makeCtx(proj, { skipMachineChecks: true }));
    const names = getResults(res).map((r) => r.name);
    expect(names).not.toContain('Helper Files');
    expect(names).not.toContain('Guidance Gates');
    expect(names).not.toContain('Hook Settings');
    expect(names).not.toContain('Agent Registry');
  }, 30000);

  it('drops the 5-minute fresh-install downgrade rule and uses honest info status for optional JS TypeScript', async () => {
    writeFileSync(join(proj, 'package.json'), '{"name":"plain-js"}\n');
    const tsCheck = await checkBuildTools(proj);
    expect(tsCheck.status).toBe('info');

    const res = await doctorCommand.action?.(makeCtx(proj, { component: 'memory' }));
    const mem = getResults(res)[0];
    expect(mem.status).toBe('warn');
    expect(mem.message).not.toContain('expected on fresh install');
  });
});
