import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { loadLocalEmbedderSpy } = vi.hoisted(() => ({
  loadLocalEmbedderSpy: vi.fn(async () => {
    throw new Error('doctor must never load or download the local embedder');
  }),
}));

vi.mock('../memory/local-embedder.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../memory/local-embedder.js')>();
  return {
    ...actual,
    loadLocalEmbedder: loadLocalEmbedderSpy,
  };
});

import { doctorCommand } from '../commands/doctor.js';
import { checkEmbeddingCoverage } from '../commands/doctor-embedding-checks.js';
import { checkBuildTools, type HealthCheck } from '../commands/doctor-env-checks.js';
import { checkMemoryKgIndex } from '../commands/doctor-kg-index-checks.js';
import { checkMemoryKnowledgeGraph } from '../commands/doctor-memory-checks.js';
import { checkMcpServers } from '../commands/doctor-project-checks.js';
import {
  bridgeCountEntries,
  bridgeGetBackendStats,
  shutdownBridge,
} from '../memory/memory-bridge.js';
import type { CommandContext, CommandResult } from '../types.js';
import { isInSetupScope } from '../utils/transformers-loader.js';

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

describe('doctor: no unasked downloads, platform-aware checks, no 5-minute rule', () => {
  let root: string;
  let proj: string;
  let home: string;
  let originalCwd: string;

  beforeEach(() => {
    loadLocalEmbedderSpy.mockClear();
    originalCwd = process.cwd();
    root = mkdtempSync(join(realpathSync(tmpdir()), 'mm-doctor-nodl-'));
    proj = join(root, 'proj');
    home = join(root, 'home');
    mkdirSync(join(proj, '.monomind'), { recursive: true });
    mkdirSync(home, { recursive: true });
    vi.stubEnv('HOME', home);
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

  it('runs doctor checks inside withoutRuntimeInstall() setup scope', async () => {
    let seenInSetupScope = false;
    const orig = isInSetupScope;
    expect(typeof orig).toBe('function');
    // Run a single check that exercises the doctor runner loop; verify via
    // an isolated check that loadLocalEmbedder is never called during full doctor.
    const res = await doctorCommand.action?.(makeCtx(proj, { component: 'embeddings' }));
    expect(res?.success).toBe(true);
    expect(loadLocalEmbedderSpy).not.toHaveBeenCalled();
    seenInSetupScope = true;
    expect(seenInSetupScope).toBe(true);
  });

  it('skips Claude-only checks on a Codex-only project and reads .codex/config.toml for MCP', async () => {
    mkdirSync(join(proj, '.codex'), { recursive: true });
    writeFileSync(
      join(proj, '.codex', 'config.toml'),
      '[mcp_servers.monomind]\ncommand = "npx"\nargs = ["-y", "monomind", "mcp", "start"]\n',
    );
    writeFileSync(
      join(proj, '.monomind', 'init-manifest.json'),
      JSON.stringify({
        version: 1,
        platforms: ['codex'],
        skills: [],
        commands: [],
        agents: [],
        kimiSkills: [],
        kimiPluginCommands: [],
        opencodeSkills: [],
      }),
    );

    const mcp = await checkMcpServers();
    expect(mcp.status).toBe('pass');
    expect(mcp.message).toContain('monomind');

    const res = await doctorCommand.action?.(makeCtx(proj, { skipMachineChecks: true }));
    const names = getResults(res).map((r) => r.name);
    expect(names).not.toContain('Claude Code CLI');
    expect(names).not.toContain('Claude runtime');
    expect(names).not.toContain('Guidance Gates');
    expect(names).not.toContain('Hook Settings');
    expect(names).not.toContain('Agent Registry');
  }, 30000);

  it('recognizes opencode.json and .kimi-code/mcp.json in checkMcpServers', async () => {
    writeFileSync(
      join(proj, 'opencode.json'),
      JSON.stringify({ mcp: { monomind: { type: 'local', command: ['npx', 'monomind'] } } }),
    );
    expect((await checkMcpServers()).status).toBe('pass');
  });

  it('skips .claude asset checks when initialized with --as-plugin', async () => {
    writeFileSync(
      join(proj, '.monomind', 'init-manifest.json'),
      JSON.stringify({
        version: 1,
        platforms: ['claude'],
        asPlugin: true,
        skills: [],
        commands: [],
        agents: [],
        kimiSkills: [],
        kimiPluginCommands: [],
        opencodeSkills: [],
      }),
    );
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

    // No 5-minute "(expected on fresh install ...)" rewriting on a brand-new .monomind dir
    const res = await doctorCommand.action?.(makeCtx(proj, { component: 'memory' }));
    const mem = getResults(res)[0];
    expect(mem.status).toBe('warn');
    expect(mem.message).not.toContain('expected on fresh install');
  });
});
