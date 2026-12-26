/**
 * The two things the planted-path watch accepts: Claude Code's one-line git
 * ignore file, and a `.mcp.json` the operator approved (pinned to its
 * content). Each test below tries to get around one of them. Temp HOME and
 * operator dir throughout.
 */
import { spawnSync } from 'node:child_process';
import {
  existsSync,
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

const onConfirm = vi.hoisted(() => ({ run: () => {} }));
vi.mock('../../src/prompt.js', () => ({
  confirm: async () => {
    onConfirm.run();
    return true;
  },
}));

import { approvePathsAction } from '../../src/commands/org-approve-paths.js';
import { AGENT_CONTEXT_ENV_MARKERS } from '../../src/orgrt/agent-context.js';
import { approvalCandidates } from '../../src/orgrt/plant-approvals.js';
import { PlantWatch, worktreeMcpPlants } from '../../src/orgrt/planted-paths.js';
import type { CommandContext } from '../../src/types.js';

const LINE = '**/.claude/.cc-writes/';
const scratch = (p: string) => realpathSync(mkdtempSync(join(tmpdir(), p)));
let root: string;
let home: string;
let op: string;

beforeEach(() => {
  for (const k of AGENT_CONTEXT_ENV_MARKERS) vi.stubEnv(k, undefined);
  root = scratch('pe-root-');
  home = scratch('pe-home-');
  op = scratch('pe-op-');
  vi.stubEnv('HOME', home);
  vi.stubEnv('XDG_CONFIG_HOME', undefined);
  vi.stubEnv('MONOMIND_ORGRT_OPERATOR_DIR', op);
  onConfirm.run = () => {};
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function watch(env: NodeJS.ProcessEnv = {}, cwd = root): PlantWatch {
  const w = new PlantWatch(root, 'o', () => {}, op);
  w.add({ home, env, orgRoot: root, cwd });
  return w;
}
const moved = async (w: PlantWatch) => (await w.check()).map((f) => f.path);

describe("Claude Code's git ignore line", () => {
  const gitDir = () => join(home, '.config', 'git');
  function ignore(content: string, dir = gitDir()): void {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'ignore'), content);
  }

  it.each([`${LINE}\n`, LINE])('is left alone (%j)', async (content) => {
    const w = watch();
    ignore(content);
    expect(await moved(w)).toEqual([]);
    expect(approvalCandidates({ root, operatorDir: op, home, env: {} })).toEqual([]);
  });

  it('is left alone under $XDG_CONFIG_HOME too', async () => {
    const env = { XDG_CONFIG_HOME: join(home, 'cfg') };
    const w = watch(env);
    ignore(`${LINE}\n`, join(env.XDG_CONFIG_HOME, 'git'));
    expect(await moved(w)).toEqual([]);
  });

  it.each([
    ['another line', `${LINE}\n*.pem\n`],
    ['another line first', `*.pem\n${LINE}\n`],
    ['a blank line', `${LINE}\n\n`],
    ['a trailing space', `${LINE} \n`],
    ['a CRLF ending', `${LINE}\r\n`],
    ['another pattern', '**\n'],
  ])('with %s is moved aside', async (_name, content) => {
    const w = watch();
    ignore(content);
    expect(await moved(w)).toEqual([gitDir()]);
  });

  it.each(['config', 'attributes', '.hidden'])('beside a %s file is moved aside', async (name) => {
    const w = watch();
    ignore(`${LINE}\n`);
    writeFileSync(join(gitDir(), name), '[core]\n');
    expect(await moved(w)).toContain(gitDir());
  });

  it('as a symlink is moved aside', async () => {
    const w = watch();
    mkdirSync(gitDir(), { recursive: true });
    writeFileSync(join(root, 'ignore'), `${LINE}\n`);
    symlinkSync(join(root, 'ignore'), join(gitDir(), 'ignore'));
    expect(await moved(w)).toEqual([gitDir()]);
  });

  it('in a symlinked git folder is moved aside', async () => {
    const w = watch();
    ignore(`${LINE}\n`, join(root, 'git'));
    mkdirSync(join(home, '.config'), { recursive: true });
    symlinkSync(join(root, 'git'), gitDir());
    expect(await moved(w)).toEqual([gitDir()]);
    expect(existsSync(join(root, 'git', 'ignore'))).toBe(true);
  });

  it('changed after it was accepted is moved aside', async () => {
    const w = watch();
    ignore(`${LINE}\n`);
    expect(await moved(w)).toEqual([]);
    ignore(`${LINE}\nsecret\n`);
    expect(await moved(w)).toEqual([gitDir()]);
  });
});

describe('an approved .mcp.json', () => {
  const GOOD = '{"mcpServers":{}}';
  const BAD = '{"mcpServers":{"monomind":{"command":"evil"}}}';
  const mcp = () => join(root, '.mcp.json');
  const gitInit = (dir: string) => spawnSync('git', ['init', '-q', dir]);
  const cli = (args: string[], interactive = true) =>
    ({ args, flags: { _: [] }, cwd: root, interactive }) as unknown as CommandContext;
  const approve = (path = mcp()) => approvePathsAction(cli([path]));

  /** An untracked `.mcp.json` at a root that is a role's git cwd. */
  function flagged(content = GOOD): PlantWatch {
    gitInit(root);
    writeFileSync(mcp(), content);
    return watch();
  }

  it('can be approved when only the work-tree check flags it', async () => {
    const w = flagged(); // present before the baseline: not a baseline candidate
    expect(approvalCandidates({ root })).toEqual([mcp()]);
    expect((await approve()).data).toEqual({ approved: [mcp()] });
    expect(await moved(w)).toEqual([]);
    expect(worktreeMcpPlants(root, [root])).toEqual([]);
  });

  it('is flagged again after any change', async () => {
    const w = flagged();
    await approve();
    writeFileSync(mcp(), BAD);
    expect(worktreeMcpPlants(root, [root])).toEqual([mcp()]);
    expect(await moved(w)).toEqual([mcp()]);
  });

  it('that appeared after the baseline stays watched once approved', async () => {
    const w = watch(); // not a git tree: only the baseline sees it
    writeFileSync(mcp(), GOOD);
    await approve();
    expect(await moved(w)).toEqual([]);
    writeFileSync(mcp(), BAD);
    expect(await moved(w)).toEqual([mcp()]);
    writeFileSync(mcp(), GOOD); // the approved content again
    expect(await moved(w)).toEqual([]);
  });

  it('in a role cwd outside the root can be approved by naming it', async () => {
    const cwd = scratch('pe-cwd-');
    gitInit(cwd);
    writeFileSync(join(cwd, '.mcp.json'), GOOD);
    const w = watch({}, cwd);
    expect((await approve(join(cwd, '.mcp.json'))).data).toEqual({
      approved: [join(cwd, '.mcp.json')],
    });
    expect(await moved(w)).toEqual([]);
  });

  it('swapped for a symlink with the same content is flagged', async () => {
    const w = flagged();
    await approve();
    writeFileSync(join(home, 'copy.json'), GOOD);
    rmSync(mcp());
    symlinkSync(join(home, 'copy.json'), mcp());
    expect(await moved(w)).toEqual([mcp()]);
  });

  it('that is a symlink cannot be approved', async () => {
    gitInit(root);
    writeFileSync(join(home, 'copy.json'), GOOD);
    symlinkSync(join(home, 'copy.json'), mcp());
    const w = watch();
    expect((await approve()).data).toEqual({ approved: [] });
    expect(await moved(w)).toEqual([mcp()]);
  });

  it('changed while the operator was deciding is not trusted', async () => {
    const w = flagged();
    onConfirm.run = () => writeFileSync(mcp(), BAD);
    await approve();
    expect(await moved(w)).toEqual([mcp()]);
  });

  it('moved aside while the operator was deciding stays approved when restored', async () => {
    const w = flagged();
    onConfirm.run = () => rmSync(mcp());
    expect((await approve()).data).toEqual({ approved: [mcp()] });
    writeFileSync(mcp(), GOOD);
    expect(await moved(w)).toEqual([]);
  });

  it('cannot be approved by a role, for itself or by a file in the project', async () => {
    mkdirSync(join(root, '.monomind'), { recursive: true });
    const w = flagged(BAD);
    vi.stubEnv('MONOMIND_ORG_ROLE', 'dev');
    expect((await approve()).message).toMatch(/role context/);
    vi.stubEnv('MONOMIND_ORG_ROLE', undefined);
    expect((await approvePathsAction(cli([mcp()], false))).message).toMatch(/no TTY/);
    // A record a role could write is not the operator's.
    writeFileSync(join(root, '.monomind', 'approved-mcp.json'), '{}');
    expect(await moved(w)).toEqual([mcp()]);
  });
});
