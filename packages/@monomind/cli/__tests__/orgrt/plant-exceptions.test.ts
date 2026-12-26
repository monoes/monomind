/**
 * The planted-path watch accepts Claude Code's one-line git ignore file. The
 * tests below try to get around that. Temp HOME and operator dir throughout.
 */
import {
  existsSync,
  mkdirSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from '../../src/__tests__/tmp-track.js';

import { AGENT_CONTEXT_ENV_MARKERS } from '../../src/orgrt/agent-context.js';
import { approvalCandidates } from '../../src/orgrt/plant-approvals.js';
import { PlantWatch } from '../../src/orgrt/planted-paths.js';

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
