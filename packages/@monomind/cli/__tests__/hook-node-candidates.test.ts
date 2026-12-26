/**
 * Which node a hook command may run when PATH has none: only an absolute path
 * named node that answers as a supported node, from the operator's record and
 * then from well-known install places in a fixed order. Nodes here are small
 * sh scripts that say which one ran.
 */
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { recordNodePath } from '../src/init/node-resolve.js';
import { hookHandlerCmd } from '../src/init/settings-generator-hooks.js';

const SHELLS = ['/bin/sh', '/bin/dash'].filter((s) => existsSync(s));
const SYSTEM = '/opt/homebrew/bin/node /usr/local/bin/node /usr/bin/node';

let root: string;
let project: string;
let bin: string;
/** Stand-ins for the three system install places, none existing at first. */
let system: string[];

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
  system = [0, 1, 2].map((i) => join(dir, `system${i}`, 'node'));
  if (record !== undefined) {
    mkdirSync(join(dir, '.monomind'));
    writeFileSync(join(dir, '.monomind', 'node-path'), record);
  }
  return dir;
}

function gate(HOME: string, { sh = '/bin/sh', PATH = bin, args = ['-c'] } = {}) {
  const command = hookHandlerCmd('pre-bash').replace(
    SYSTEM,
    system.map((p) => `"${p}"`).join(' '),
  );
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

describe.each(SHELLS)('well-known places, through %s', (sh) => {
  const nvm = (h: string, v: string) => join(h, '.nvm/versions/node', v, 'bin/node');

  it('tries them in a fixed order after a stale record', () => {
    const HOME = home('/gone/node\n');
    const places = [
      nvm(HOME, 'v22.3.0'),
      join(HOME, '.volta/bin/node'),
      system[2],
      system[1],
      system[0],
    ];
    const names = ['nvm', 'volta', 'usr', 'local', 'brew'];
    for (const [i, place] of places.entries()) {
      fakeNode(place, names[i]);
      expect(ran(gate(HOME, { sh }))).toEqual([7, names[i]]);
    }
  });

  it('takes the newest supported nvm version', () => {
    const HOME = home();
    fakeNode(nvm(HOME, 'v20.0.0'), 'node20', 'v20.0.0');
    fakeNode(nvm(HOME, 'v22.3.0'), 'node22', 'v22.3.0');
    fakeNode(nvm(HOME, 'v9.0.0'), 'node9', 'v9.0.0');
    expect(ran(gate(HOME, { sh }))).toEqual([7, 'node22']);
  });

  it.each([
    ['fnm', '.local/share/fnm/node-versions/v22.3.0/installation/bin/node'],
    ['fnm-mac', 'Library/Application Support/fnm/node-versions/v22.3.0/installation/bin/node'],
    ['mise', '.local/share/mise/installs/node/22.3.0/bin/node'],
  ])('finds a %s install', (name, place) => {
    const HOME = home();
    fakeNode(join(HOME, place), name);
    expect(ran(gate(HOME, { sh }))).toEqual([7, name]);
  });

  it('blocks only when nothing works, and unmatched patterns say nothing', () => {
    const r = gate(home(), { sh });
    expect(r.status).toBe(2);
    expect(r.stderr.trim().split('\n')).toHaveLength(1);
    expect(r.stderr).toContain('BLOCKED');
  });
});

it.runIf(existsSync('/bin/zsh'))('the lookup itself also runs under zsh, matched or not', () => {
  const lookup = (HOME: string) => {
    const body = /^sh -c '(.*)'$/s.exec(hookHandlerCmd('pre-bash'))![1];
    const script = body
      .replace(SYSTEM, system.map((p) => `"${p}"`).join(' '))
      .replace(/exec "\$n".*$/s, 'echo "found $n"');
    return spawnSync('/bin/zsh', ['-f', '-c', script], {
      cwd: project,
      env: { HOME, PATH: bin, CLAUDE_PROJECT_DIR: project },
      encoding: 'utf-8',
    });
  };
  const empty = lookup(home());
  expect([empty.status, empty.stderr.includes('no matches')]).toEqual([2, false]);
  const HOME = home();
  const node = fakeNode(join(HOME, '.nvm/versions/node/v22.3.0/bin/node'), 'zsh');
  expect(lookup(HOME).stdout.trim()).toBe(`found ${node}`);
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
