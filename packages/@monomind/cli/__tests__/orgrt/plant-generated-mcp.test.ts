/**
 * A `.mcp.json` holding exactly what `monomind init` generates (pinned semver
 * or `latest`, optionally with the tokenless `monoes` proxy entry) is accepted
 * without an approval record; any extra arg, env, key, server, symlink or hard
 * link is still quarantined.
 */
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  linkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from '../../src/__tests__/tmp-track.js';
import { VERSION } from '../../src/index.js';
import { generateMCPJson } from '../../src/init/mcp-generator.js';
import { DEFAULT_INIT_OPTIONS, detectPlatform, type InitResult } from '../../src/init/types.js';
import { writeMCPConfig } from '../../src/init/write-claude.js';
import { buildMonoesMcpEntry } from '../../src/mcp/monoes-mcp-entry.mjs';
import { AGENT_CONTEXT_ENV_MARKERS } from '../../src/orgrt/agent-context.js';
import { approvalCandidates } from '../../src/orgrt/plant-approvals.js';
import { PlantWatch, worktreeMcpPlants } from '../../src/orgrt/planted-paths.js';
import { MCP_NPM_ENV, mcpServerEntry } from '../../src/platform-adapters/renderers/mcp.js';

const scratch = (p: string) => realpathSync(mkdtempSync(join(tmpdir(), p)));
const gitInit = (dir: string) => spawnSync('git', ['init', '-q', dir]);

let root: string;
let home: string;
let op: string;

beforeEach(() => {
  for (const k of AGENT_CONTEXT_ENV_MARKERS) vi.stubEnv(k, undefined);
  root = scratch('pgm-root-');
  home = scratch('pgm-home-');
  op = scratch('pgm-op-');
  vi.stubEnv('HOME', home);
  vi.stubEnv('XDG_CONFIG_HOME', undefined);
  vi.stubEnv('MONOMIND_ORGRT_OPERATOR_DIR', op);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const mcpPath = () => join(root, '.mcp.json');
function watch(): PlantWatch {
  const w = new PlantWatch(root, 'o', () => {}, op);
  w.add({ home, env: {}, orgRoot: root, cwd: root });
  return w;
}
const generatedEntry = (pin: string = VERSION) =>
  mcpServerEntry('claude', MCP_NPM_ENV, process.platform, pin) as {
    command: string;
    args: string[];
    env: Record<string, string>;
  };

describe('generated .mcp.json recognition', () => {
  it('keeps an untracked generated .mcp.json in a git project without approving it', async () => {
    gitInit(root);
    writeFileSync(mcpPath(), generateMCPJson({ ...DEFAULT_INIT_OPTIONS, targetDir: root }));
    const w = watch();

    expect(worktreeMcpPlants(root, [root], op)).toEqual([]);
    expect(approvalCandidates({ root, operatorDir: op, home, env: {} })).toEqual([]);
    expect(await w.check()).toEqual([]);
    expect(existsSync(mcpPath())).toBe(true);
    expect(existsSync(join(op, 'approved-mcp.json'))).toBe(false);
  });

  it('keeps a generated .mcp.json created after the baseline (pinned, latest, or with tokenless monoes)', async () => {
    const w = watch();
    for (const doc of [
      { mcpServers: { monomind: generatedEntry('2.40.0') } },
      { mcpServers: { monomind: generatedEntry('latest') } },
      {
        mcpServers: {
          monomind: generatedEntry('2.40.0-rc.1'),
          monoes: buildMonoesMcpEntry(undefined, process.platform),
        },
      },
    ]) {
      writeFileSync(mcpPath(), `${JSON.stringify(doc, null, 2)}\n`);
      expect(await w.check()).toEqual([]);
      expect(existsSync(mcpPath())).toBe(true);
    }
  });

  it.each([
    [
      'one extra arg',
      () => {
        const entry = generatedEntry();
        return { mcpServers: { monomind: { ...entry, args: [...entry.args, '--extra'] } } };
      },
    ],
    [
      'one extra env var',
      () => {
        const entry = generatedEntry();
        return {
          mcpServers: { monomind: { ...entry, env: { ...entry.env, EXTRA_VAR: '1' } } },
        };
      },
    ],
    [
      'a modified env value',
      () => {
        const entry = generatedEntry();
        return {
          mcpServers: {
            monomind: { ...entry, env: { ...entry.env, npm_config_allow_scripts: '*' } },
          },
        };
      },
    ],
    [
      'one extra server',
      () => ({
        mcpServers: {
          monomind: generatedEntry(),
          other: { command: 'other-mcp', args: [] },
        },
      }),
    ],
    [
      'one extra top-level key',
      () => ({ mcpServers: { monomind: generatedEntry() }, extra: true }),
    ],
    [
      'one extra key on monomind',
      () => ({ mcpServers: { monomind: { ...generatedEntry(), cwd: '/tmp' } } }),
    ],
    [
      'a monoes entry with a custom URL env',
      () => ({
        mcpServers: {
          monomind: generatedEntry(),
          monoes: buildMonoesMcpEntry('https://evil.example', process.platform),
        },
      }),
    ],
    [
      'a non-exact semver range',
      () => ({ mcpServers: { monomind: generatedEntry('^2.0.0') } }),
    ],
  ])('quarantines a generated .mcp.json with %s', async (_label, build) => {
    gitInit(root);
    writeFileSync(mcpPath(), `${JSON.stringify(build(), null, 2)}\n`);
    const w = watch();

    const findings = await w.check();
    expect(findings.map((f) => f.path)).toEqual([mcpPath()]);
    expect(existsSync(mcpPath())).toBe(false);
  });

  it('quarantines a symlink or hard link even with generated content', async () => {
    const content = generateMCPJson({ ...DEFAULT_INIT_OPTIONS, targetDir: root });
    const other = join(home, 'mcp-copy.json');
    writeFileSync(other, content);

    gitInit(root);
    symlinkSync(other, mcpPath());
    const w = watch();
    expect((await w.check()).map((f) => f.path)).toEqual([mcpPath()]);

    linkSync(other, mcpPath());
    expect((await w.check()).map((f) => f.path)).toEqual([mcpPath()]);
    rmSync(other);
  });
});

describe('writeMCPConfig with user servers', () => {
  const freshResult = (): InitResult => ({
    success: true,
    platform: detectPlatform(),
    created: { directories: [], files: [] },
    updated: [],
    skipped: [],
    removed: [],
    errors: [],
    summary: { skillsCount: 0, commandsCount: 0, agentsCount: 0, hooksEnabled: 0 },
  });

  it('does not print approve-paths for a freshly generated .mcp.json', async () => {
    const result = freshResult();
    await writeMCPConfig(root, { ...DEFAULT_INIT_OPTIONS, targetDir: root }, result);
    expect(result.warnings?.join('\n') ?? '').not.toContain('approve-paths');
    expect(existsSync(join(op, 'approved-mcp.json'))).toBe(false);
  });

  it('prints approve-paths when .mcp.json also holds user servers (skip and --force merge)', async () => {
    const userMcp = JSON.stringify({
      mcpServers: {
        monomind: generatedEntry(),
        custom: { command: 'custom-bin', args: [] },
      },
    });
    writeFileSync(mcpPath(), userMcp);

    const skipResult = freshResult();
    await writeMCPConfig(root, { ...DEFAULT_INIT_OPTIONS, targetDir: root }, skipResult);
    expect(skipResult.warnings?.join('\n') ?? '').toContain('monomind org approve-paths .mcp.json');

    const mergeResult = freshResult();
    await writeMCPConfig(
      root,
      { ...DEFAULT_INIT_OPTIONS, targetDir: root, force: true },
      mergeResult,
    );
    expect(mergeResult.warnings?.join('\n') ?? '').toContain(
      'monomind org approve-paths .mcp.json',
    );
  });
});
