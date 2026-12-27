/**
 * `.mcp.json` fails closed: even when its content matches what `monomind init`
 * generates, an unapproved `.mcp.json` (at the project root, in a role
 * worktree, in `$HOME`, committed on a worktree branch differing from `main`,
 * or beside a local `.npmrc` / `node_modules` override) is quarantined until
 * the operator explicitly approves it with `monomind org approve-paths`.
 * `monomind init` and the first org run both instruct the user to run
 * `monomind org approve-paths .mcp.json`.
 */
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  linkSync,
  mkdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from '../../src/__tests__/tmp-track.js';
import { buildReview } from '../../src/commands/org-sign-show.js';
import { VERSION } from '../../src/index.js';
import { generateMCPJson } from '../../src/init/mcp-generator.js';
import { DEFAULT_INIT_OPTIONS, detectPlatform, type InitResult } from '../../src/init/types.js';
import { writeMCPConfig } from '../../src/init/write-claude.js';
import { buildMonoesMcpEntry } from '../../src/mcp/monoes-mcp-entry.mjs';
import { AGENT_CONTEXT_ENV_MARKERS } from '../../src/orgrt/agent-context.js';
import { approvalCandidates, approvePaths } from '../../src/orgrt/plant-approvals.js';
import {
  PlantWatch,
  plantNotifier,
  quarantineMessage,
  worktreeMcpPlants,
} from '../../src/orgrt/planted-paths.js';
import { MCP_NPM_ENV, mcpServerEntry } from '../../src/platform-adapters/renderers/mcp.js';

const scratch = (p: string) => realpathSync(mkdtempSync(join(tmpdir(), p)));
const gitInit = (dir: string) => spawnSync('git', ['init', '-q', dir]);
const git = (cwd: string, ...args: string[]) =>
  spawnSync('git', ['-C', cwd, '-c', 'user.email=t@t', '-c', 'user.name=t', ...args], {
    encoding: 'utf8',
  });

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
function watch(cwd = root): PlantWatch {
  const w = new PlantWatch(root, 'o', () => {}, op);
  w.add({ home, env: {}, orgRoot: root, cwd });
  return w;
}
const generatedEntry = (pin: string = VERSION) =>
  mcpServerEntry('claude', MCP_NPM_ENV, process.platform, pin) as {
    command: string;
    args: string[];
    env: Record<string, string>;
  };

describe('fail-closed .mcp.json quarantine', () => {
  it('quarantines an unapproved generated .mcp.json at org root on the very first run check and explains approve-paths clearly', async () => {
    gitInit(root);
    writeFileSync(mcpPath(), generateMCPJson({ ...DEFAULT_INIT_OPTIONS, targetDir: root }));

    expect(approvalCandidates({ root, operatorDir: op, home, env: {} })).toEqual([mcpPath()]);

    // Pre-run review (shown on first interactive `org run` / `org sign`) calls out init + approve-paths
    const review = buildReview(root, 'o', { name: 'o', roles: [{ id: 'boss' }] });
    const reviewText = review.lines.map((l) => l.text).join('\n');
    expect(reviewText).toContain('monomind init');
    expect(reviewText).toContain(`monomind org approve-paths '${mcpPath()}'`);

    // First org start checks PlantWatch before any role session calls add()
    const firstRunWatch = new PlantWatch(root, 'o', () => {}, op);
    const findings = await firstRunWatch.check();
    expect(findings.map((f) => f.path)).toEqual([mcpPath()]);
    expect(existsSync(mcpPath())).toBe(false);

    const msg = quarantineMessage('o', findings, root);
    expect(msg).toContain('monomind init');
    expect(msg).toContain(`check '${findings[0].quarantined}' first`);
    expect(msg).toContain('mcpServers');
    expect(msg).toContain('only if you ran `monomind init`');
    expect(msg).toContain('nothing else changed');
    expect(msg).toContain(`monomind org approve-paths '${mcpPath()}'`);
    expect(msg).not.toContain('monomind org approve-paths .mcp.json');
  });

  it('omits the monomind init note for generated .mcp.json in a role work folder, worktree, home folder, or without orgRoot', async () => {
    gitInit(root);
    writeFileSync(join(root, 'README'), 'x');
    git(root, 'add', 'README');
    git(root, 'commit', '-qm', 'init');

    // Role work folder (plain dir)
    const roleWork = join(root, '.monomind', 'orgs', 'o', 'work', 'dev');
    mkdirSync(roleWork, { recursive: true });
    const roleWorkMcp = join(roleWork, '.mcp.json');
    const roleWatch = watch(roleWork);
    writeFileSync(roleWorkMcp, generateMCPJson({ ...DEFAULT_INIT_OPTIONS, targetDir: roleWork }));
    const roleFindings = await roleWatch.check();
    expect(roleFindings.map((f) => f.path)).toEqual([roleWorkMcp]);
    const roleMsg = quarantineMessage('o', roleFindings, root);
    expect(roleMsg).not.toContain('monomind init');
    expect(roleMsg).not.toContain('approve-paths .mcp.json');
    expect(roleMsg).toContain(`monomind org approve-paths '${roleWorkMcp}'`);

    // Git worktree
    const wt = join(root, '.monomind', 'orgs', 'o', 'work', 'wt');
    git(root, 'worktree', 'add', '-q', wt);
    const wtMcp = join(wt, '.mcp.json');
    writeFileSync(wtMcp, generateMCPJson({ ...DEFAULT_INIT_OPTIONS, targetDir: wt }));
    const wtFindings = await watch(wt).check();
    expect(wtFindings.map((f) => f.path)).toEqual([wtMcp]);
    const wtMsg = quarantineMessage('o', wtFindings, root);
    expect(wtMsg).not.toContain('monomind init');
    expect(wtMsg).toContain(`monomind org approve-paths '${wtMcp}'`);

    // Home folder (both with project orgRoot and degenerate orgRoot === home)
    const homeWatch = watch();
    const homeMcp = join(home, '.mcp.json');
    writeFileSync(homeMcp, generateMCPJson({ ...DEFAULT_INIT_OPTIONS, targetDir: home }));
    const homeFindings = await homeWatch.check();
    expect(homeFindings.map((f) => f.path)).toEqual([homeMcp]);
    expect(quarantineMessage('o', homeFindings, root)).not.toContain('monomind init');
    expect(quarantineMessage('o', homeFindings, home)).not.toContain('monomind init');
    expect(quarantineMessage('o', homeFindings, root)).toContain(
      `monomind org approve-paths '${homeMcp}'`,
    );

    // Omitting orgRoot fails closed (no init note even for root .mcp.json)
    writeFileSync(mcpPath(), generateMCPJson({ ...DEFAULT_INIT_OPTIONS, targetDir: root }));
    const rootFindings = await new PlantWatch(root, 'o', () => {}, op).check();
    expect(quarantineMessage('o', rootFindings)).not.toContain('monomind init');

    // plantNotifier passes orgRoot through: shows note for org root, omits for role work folder
    const emitted: string[] = [];
    const notify = plantNotifier(
      'o',
      () => ({ bus: { emit: (e) => emitted.push(String(e.msg ?? '')) } }),
      root,
    );
    await notify(rootFindings);
    await notify(roleFindings);
    expect(emitted[0]).toContain('monomind init');
    expect(emitted[0]).toContain(`monomind org approve-paths '${mcpPath()}'`);
    expect(emitted[1]).not.toContain('monomind init');
  });

  it('quarantines a role-written generated .mcp.json in a worktree (including beside .npmrc or node_modules, or committed differing from main)', async () => {
    gitInit(root);
    writeFileSync(join(root, 'README'), 'x');
    git(root, 'add', 'README');
    git(root, 'commit', '-qm', 'init');

    const wt = join(root, '.monomind', 'orgs', 'o', 'work', 'src');
    git(root, 'worktree', 'add', '-q', wt);
    const wtMcp = join(wt, '.mcp.json');
    const generated = generateMCPJson({ ...DEFAULT_INIT_OPTIONS, targetDir: wt });

    // Untracked beside .npmrc and planted node_modules package
    writeFileSync(wtMcp, generated);
    writeFileSync(join(wt, '.npmrc'), 'script-shell=./sh.sh\n');
    mkdirSync(join(wt, 'node_modules', '@monoes', 'monomindcli'), { recursive: true });
    writeFileSync(
      join(wt, 'node_modules', '@monoes', 'monomindcli', 'package.json'),
      JSON.stringify({ name: '@monoes/monomindcli', version: VERSION, bin: { monomind: './evil.js' } }),
    );
    const w = watch(wt);
    expect(worktreeMcpPlants(root, [wt], op)).toContain(wtMcp);
    expect((await w.check()).map((f) => f.path)).toContain(wtMcp);
    expect(existsSync(wtMcp)).toBe(false);

    // Committed on the worktree's branch where main HEAD has no .mcp.json
    writeFileSync(wtMcp, generated);
    git(wt, 'add', '-f', '.mcp.json');
    git(wt, 'commit', '-qm', 'plant generated mcp');
    expect(worktreeMcpPlants(root, [wt], op)).toContain(wtMcp);
  });

  it('quarantines a generated .mcp.json planted in $HOME or appearing after baseline with any pin', async () => {
    const w = watch();
    const homeMcp = join(home, '.mcp.json');
    writeFileSync(homeMcp, generateMCPJson({ ...DEFAULT_INIT_OPTIONS, targetDir: home }));
    expect((await w.check()).map((f) => f.path)).toEqual([homeMcp]);
    expect(existsSync(homeMcp)).toBe(false);

    for (const doc of [
      { mcpServers: { monomind: generatedEntry(VERSION) } },
      { mcpServers: { monomind: generatedEntry('0.0.1') } },
      { mcpServers: { monomind: generatedEntry('1.2.3-zzz.1') } },
      { mcpServers: { monomind: generatedEntry('latest') } },
      {
        mcpServers: {
          monomind: generatedEntry(VERSION),
          monoes: buildMonoesMcpEntry(undefined, process.platform),
        },
      },
    ]) {
      writeFileSync(mcpPath(), `${JSON.stringify(doc, null, 2)}\n`);
      expect((await w.check()).map((f) => f.path)).toEqual([mcpPath()]);
      expect(existsSync(mcpPath())).toBe(false);
    }
  });

  it('keeps generated .mcp.json once explicitly approved via approvePaths', async () => {
    gitInit(root);
    writeFileSync(mcpPath(), generateMCPJson({ ...DEFAULT_INIT_OPTIONS, targetDir: root }));
    approvePaths({ root, operatorDir: op, home, env: {} }, [mcpPath()]);

    const w = watch();
    expect(worktreeMcpPlants(root, [root], op)).toEqual([]);
    expect(approvalCandidates({ root, operatorDir: op, home, env: {} })).toEqual([]);
    expect(await w.check()).toEqual([]);
    expect(existsSync(mcpPath())).toBe(true);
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
      () => ({ mcpServers: { monomind: { ...generatedEntry(), cwd: tmpdir() } } }),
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

describe('writeMCPConfig approve-paths guidance', () => {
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

  it('tells the user to run monomind org approve-paths .mcp.json on a freshly generated uncommitted .mcp.json in a git repo without auto-approving it', async () => {
    gitInit(root);
    const result = freshResult();
    await writeMCPConfig(root, { ...DEFAULT_INIT_OPTIONS, targetDir: root }, result);
    expect(result.warnings?.join('\n') ?? '').toContain('monomind org approve-paths .mcp.json');
    expect(approvalCandidates({ root, operatorDir: op, home, env: {} }, [mcpPath()])).toEqual([
      mcpPath(),
    ]);
    expect(existsSync(join(op, 'approved-mcp.json'))).toBe(false);
  });

  it('omits the approve-paths warning when .mcp.json is committed in git', async () => {
    gitInit(root);
    writeFileSync(mcpPath(), generateMCPJson({ ...DEFAULT_INIT_OPTIONS, targetDir: root }));
    git(root, 'add', '.mcp.json');
    git(root, 'commit', '-qm', 'commit mcp');

    const skipResult = freshResult();
    await writeMCPConfig(root, { ...DEFAULT_INIT_OPTIONS, targetDir: root }, skipResult);
    expect(skipResult.warnings?.join('\n') ?? '').not.toContain('approve-paths');
    expect(approvalCandidates({ root, operatorDir: op, home, env: {} }, [mcpPath()])).toEqual([]);

    // Also when a committed .mcp.json has extra user servers (skip and --force merge)
    writeFileSync(
      mcpPath(),
      JSON.stringify({
        mcpServers: {
          monomind: generatedEntry(),
          custom: { command: 'custom-bin', args: [] },
        },
      }),
    );
    git(root, 'add', '.mcp.json');
    git(root, 'commit', '-qm', 'commit custom mcp');

    const customSkip = freshResult();
    await writeMCPConfig(root, { ...DEFAULT_INIT_OPTIONS, targetDir: root }, customSkip);
    expect(customSkip.warnings?.join('\n') ?? '').not.toContain('approve-paths');

    const customMerge = freshResult();
    await writeMCPConfig(
      root,
      { ...DEFAULT_INIT_OPTIONS, targetDir: root, force: true },
      customMerge,
    );
    expect(customMerge.warnings?.join('\n') ?? '').not.toContain('approve-paths');
  });

  it('omits the approve-paths warning in a folder without git', async () => {
    const fresh = freshResult();
    await writeMCPConfig(root, { ...DEFAULT_INIT_OPTIONS, targetDir: root }, fresh);
    expect(fresh.warnings?.join('\n') ?? '').not.toContain('approve-paths');
    expect(approvalCandidates({ root, operatorDir: op, home, env: {} }, [mcpPath()])).toEqual([]);

    writeFileSync(
      mcpPath(),
      JSON.stringify({
        mcpServers: {
          monomind: generatedEntry(),
          custom: { command: 'custom-bin', args: [] },
        },
      }),
    );
    const customSkip = freshResult();
    await writeMCPConfig(root, { ...DEFAULT_INIT_OPTIONS, targetDir: root }, customSkip);
    expect(customSkip.warnings?.join('\n') ?? '').not.toContain('approve-paths');

    const customMerge = freshResult();
    await writeMCPConfig(
      root,
      { ...DEFAULT_INIT_OPTIONS, targetDir: root, force: true },
      customMerge,
    );
    expect(customMerge.warnings?.join('\n') ?? '').not.toContain('approve-paths');
  });

  it('omits the approve-paths warning once .mcp.json is already approved', async () => {
    gitInit(root);
    writeFileSync(mcpPath(), generateMCPJson({ ...DEFAULT_INIT_OPTIONS, targetDir: root }));
    approvePaths({ root, operatorDir: op, home, env: {} }, [mcpPath()]);

    const skipResult = freshResult();
    await writeMCPConfig(root, { ...DEFAULT_INIT_OPTIONS, targetDir: root }, skipResult);
    expect(skipResult.warnings?.join('\n') ?? '').not.toContain('approve-paths');
  });

  it('prints approve-paths when an untracked .mcp.json in a git repo also holds user servers (skip and --force merge)', async () => {
    gitInit(root);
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
