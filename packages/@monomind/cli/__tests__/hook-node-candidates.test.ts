/**
 * Which node a hook command may run when PATH has none: only an absolute path
 * named node that answers as a supported node, from the operator's record and
 * then /usr/bin/node. Every place the lookup names must be one no org role can
 * create or replace. Nodes here are small sh scripts that say which one ran.
 */
import { spawnSync } from 'node:child_process';
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { recordNodePath, RESOLVE_NODE_ASSIGN } from '../src/init/node-resolve.js';
import { hookHandlerCmd } from '../src/init/settings-generator-hooks.js';
import { isOperatorProtected } from '../src/orgrt/operator-protected-paths.js';

const SHELLS = ['/bin/sh', '/bin/dash'].filter((s) => existsSync(s));
const SYSTEM = 't /usr/bin/node';

let root: string;
let project: string;
let bin: string;
/** Stand-in for /usr/bin/node, not existing at first. */
let system: string;

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'hook-candidates-')));
  project = join(root, 'my project');
  mkdirSync(join(project, '.claude', 'helpers'), { recursive: true });
  bin = join(root, 'tools');
  mkdirSync(bin);
  for (const tool of ['sh', 'dirname', 'cat']) {
    const from = [`/bin/${tool}`, `/usr/bin/${tool}`].find((p) => existsSync(p))!;
    symlinkSync(from, join(bin, tool));
  }
});

/** A runnable `node` that answers `-v` with `version` and prints `name` + its stdin. */
function fakeNode(file: string, name: string, version = 'v22.1.0'): string {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(
    file,
    `#!/bin/sh\nif [ "$1" = -v ]; then echo ${version}; exit 0; fi\n` +
      `echo "RAN ${name}"; cat; exit 7\n`,
  );
  chmodSync(file, 0o755);
  return file;
}

function home(record?: string): string {
  const dir = mkdtempSync(join(root, 'home '));
  system = join(dir, 'system', 'node');
  if (record !== undefined) {
    mkdirSync(join(dir, '.monomind'));
    writeFileSync(join(dir, '.monomind', 'node-path'), record);
  }
  return dir;
}

function gate(HOME: string, { sh = '/bin/sh', PATH = bin, args = ['-c'] } = {}) {
  const command = hookHandlerCmd('pre-bash').replace(SYSTEM, `t "${system}"`);
  return spawnSync(sh, [...args, command], {
    cwd: project,
    env: { HOME, PATH, CLAUDE_PROJECT_DIR: project },
    encoding: 'utf-8',
    input: 'payload',
    timeout: 20_000,
  });
}

const ran = (r: ReturnType<typeof gate>) => [r.status, /RAN (\S+)/.exec(r.stdout)?.[1]];

describe.each(SHELLS)('the recorded path, through %s', (sh) => {
  it('never runs a path relative to the project, whatever it looks like', () => {
    fakeNode(join(project, 'C:', 'Program Files', 'nodejs', 'node.exe'), 'planted');
    const r = gate(home('C:/Program Files/nodejs/node.exe\n'), { sh });
    expect(ran(r)).toEqual([2, undefined]);
  });

  it('takes the drive-letter form only when the shell runs on Windows', () => {
    fakeNode(join(project, 'D:', 'nodejs', 'node.exe'), 'windows');
    const winBin = mkdtempSync(join(root, 'win-'));
    for (const tool of ['sh', 'dirname', 'cat']) symlinkSync(join(bin, tool), join(winBin, tool));
    writeFileSync(join(winBin, 'uname'), '#!/bin/sh\necho MINGW64_NT-10.0\n');
    chmodSync(join(winBin, 'uname'), 0o755);
    const r = gate(home('D:/nodejs/node.exe\n'), { sh, PATH: winBin });
    expect(ran(r)).toEqual([7, 'windows']);
    // What `node -p process.execPath` prints there; on this disk it is a file name.
    // The PATH entry is for this disk only: a name without a slash is looked up there.
    const file = 'E:\\nodejs\\node.exe';
    symlinkSync(fakeNode(join(project, file), 'backslashes'), join(winBin, file));
    const printed = gate(home('E:\\nodejs\\node.exe\r\n'), { sh, PATH: winBin });
    expect(ran(printed)).toEqual([7, 'backslashes']);
    expect(ran(gate(home('E:\\nodejs\\node.exe\n'), { sh }))).toEqual([2, undefined]);
  });

  it('takes only a program named node', () => {
    const other = fakeNode(join(root, 'named', 'true'), 'other');
    expect(ran(gate(home(`${other}\n`), { sh }))).toEqual([2, undefined]);
  });

  it('reads a record with CRLF line endings', () => {
    const node = fakeNode(join(root, 'crlf', 'node'), 'crlf');
    expect(ran(gate(home(`${node}\r\n`), { sh }))).toEqual([7, 'crlf']);
  });

  it('skips a "node" that does not answer as a supported one', () => {
    const mute = fakeNode(join(root, 'mute', 'node'), 'mute', '');
    const old = fakeNode(join(root, 'old', 'node'), 'old', 'v12.22.0');
    const good = fakeNode(join(root, 'good', 'node'), 'good');
    expect(ran(gate(home(`${mute}\n${old}\n`), { sh }))).toEqual([2, undefined]);
    expect(ran(gate(home(`${mute}\n${old}\n${good}\n`), { sh }))).toEqual([7, 'good']);
  });

  it('leaves the hook input for the hook', () => {
    const node = fakeNode(join(root, 'stdin', 'node'), 'stdin');
    expect(gate(home(`${node}\n`), { sh }).stdout).toContain('payload');
  });
});

describe.each(SHELLS)('after the record, through %s', (sh) => {
  it('tries /usr/bin/node when the record is stale', () => {
    const HOME = home('/gone/node\n');
    fakeNode(system, 'usr');
    expect(ran(gate(HOME, { sh }))).toEqual([7, 'usr']);
  });

  it('blocks rather than run an install a role could have created', () => {
    const HOME = home();
    for (const place of [
      '.volta/bin/node',
      '.nvm/versions/node/v22.3.0/bin/node',
      '.local/share/fnm/node-versions/v22.3.0/installation/bin/node',
      'Library/Application Support/fnm/node-versions/v22.3.0/installation/bin/node',
      '.local/share/mise/installs/node/22.3.0/bin/node',
    ])
      fakeNode(join(HOME, place), 'planted');
    const r = gate(HOME, { sh });
    expect(ran(r)).toEqual([2, undefined]);
    expect(r.stderr.trim().split('\n')).toHaveLength(1);
    expect(r.stderr).toContain('BLOCKED');
  });
});

describe('every place the lookup names', () => {
  // A new one must be added here, with the reason no role can write it.
  const RECORD = '$HOME/.monomind/node-path';
  const SYSTEM_NODE = '/usr/bin/node';

  it('is the operator record or /usr/bin/node, and nothing is searched for', () => {
    const named = RESOLVE_NODE_ASSIGN.matchAll(/(?<![*\w\]:])(?:\$HOME)?\/[\w.][\w./-]*[\w.]/g);
    const paths = [...new Set([...named].map((m) => m[0]))].filter((p) => p !== '/dev/null');
    expect(paths.sort()).toEqual([RECORD, SYSTEM_NODE]);
    expect(RESOLVE_NODE_ASSIGN).not.toMatch(/\/\*\/|~/);
  });

  it('the record is denied to roles, existing or not', () => {
    const h = home();
    const record = RECORD.replace('$HOME', h);
    expect(isOperatorProtected(record, { home: h, env: {}, cwd: project }, (p) => p)).toBeDefined();
  });

  // reason: root owns every path, and Windows has no /usr/bin of its own.
  it.skipIf(process.getuid?.() === 0 || process.platform === 'win32')(
    '/usr/bin belongs to root, outside every tree a role is given',
    () => {
      expect(statSync('/usr/bin').uid).toBe(0);
      expect(() => accessSync('/usr/bin', constants.W_OK)).toThrow();
    },
  );
});

it('with node on PATH starts it exactly once', () => {
  const onPath = mkdtempSync(join(root, 'onpath-'));
  const log = join(onPath, 'log');
  writeFileSync(join(onPath, 'node'), `#!/bin/sh\necho "$@" >> "${log}"\nexit 7\n`);
  chmodSync(join(onPath, 'node'), 0o755);
  expect(gate(home('/gone/node\n'), { PATH: `${onPath}:${bin}` }).status).toBe(7);
  expect(readFileSync(log, 'utf-8').trim().split('\n')).toHaveLength(1);
});

describe('recordNodePath compares real paths', () => {
  const setup = () => {
    const base = mkdtempSync(join(root, 'rec-'));
    const proj = join(base, 'proj');
    const out = join(base, 'out');
    for (const dir of [join(proj, 'bin'), out]) mkdirSync(dir, { recursive: true });
    fakeNode(join(proj, 'bin', 'node'), 'project');
    return { base, proj, out, h: join(base, 'home') };
  };

  it('rejects a link that leads into the project', () => {
    const { proj, out, h } = setup();
    symlinkSync(join(proj, 'bin', 'node'), join(out, 'node'));
    expect(recordNodePath(proj, h, join(out, 'node'))).toBe(false);
  });

  it('rejects a project node whichever side is reached through a link', () => {
    const { base, proj, h } = setup();
    const linked = join(base, 'linked');
    symlinkSync(proj, linked);
    expect(recordNodePath(linked, h, join(proj, 'bin', 'node'))).toBe(false);
    expect(recordNodePath(proj, h, join(linked, 'bin', 'node'))).toBe(false);
  });
});
