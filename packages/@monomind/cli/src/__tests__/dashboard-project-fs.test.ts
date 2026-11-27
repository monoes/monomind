/**
 * ui/project-fs.mjs, the filesystem the dashboard's modules use, and the rule
 * that they use it.
 */
import {
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { tmp } from './dashboard-project-harness.js';

const uiDir = fileURLToPath(new URL('../ui/', import.meta.url));
const posix = process.platform !== 'win32';
/** These own a credential store (or are the filesystem module itself). */
const OWNERS = [
  'human-auth.mjs',
  'project-fs.mjs',
  'server-dashboard-token.mjs',
  'trusted-projects.mjs',
];

describe('dashboard modules', () => {
  const modules = readdirSync(uiDir).filter((f) => f.endsWith('.mjs'));
  const source = (f: string) => readFileSync(join(uiDir, f), 'utf8');

  it('reach the filesystem through project-fs.mjs', () => {
    const direct = modules.filter((f) =>
      /(from\s+|import\(\s*|require\(\s*)['"](node:)?fs(\/promises)?['"]/.test(source(f)),
    );
    expect(direct.sort()).toEqual(OWNERS);
  });

  it('call only what it provides', async () => {
    const { default: projectFs } = await import('../ui/project-fs.mjs' as string);
    for (const f of modules.filter((m) => !OWNERS.includes(m))) {
      if (!source(f).includes("'./project-fs.mjs'")) continue;
      for (const [, name] of source(f).matchAll(/(?<![-.\w])fs\.([a-zA-Z]+)\b/g))
        if (name !== 'Stats') expect(projectFs, `${f}: fs.${name}`).toHaveProperty(name);
    }
  });

  it('are all copied into the build', () => {
    const pkg = JSON.parse(readFileSync(join(uiDir, '..', '..', 'package.json'), 'utf8'));
    for (const script of ['build', 'build:loose'])
      for (const f of modules) expect(pkg.scripts[script], f).toContain(`src/ui/${f} `);
  });
});

describe.skipIf(!posix)('project-fs', () => {
  let fs: any;
  let isDeniedPath: (p: string, o?: { read: boolean }) => boolean;
  let project: string;
  let store: string;
  let secret: string;

  beforeEach(async () => {
    const mod = await import('../ui/project-fs.mjs' as string);
    fs = mod.default;
    isDeniedPath = mod.isDeniedPath;
    project = tmp('dash-fs-', homedir());
    store = join(homedir(), '.monomind', 'orgrt-operator', `fs-${process.pid}`);
    mkdirSync(store, { recursive: true });
    secret = join(store, 'one.json');
    writeFileSync(secret, 'kept');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    for (const p of [project, store]) rmSync(p, { recursive: true, force: true });
  });

  const refused = (fn: () => unknown) => expect(fn).toThrow(/credential location/);

  it('reads nothing from a denied location', () => {
    symlinkSync(store, join(project, 'dir'));
    linkSync(secret, join(project, 'hard'));
    for (const p of [secret, join(project, 'dir', 'one.json'), join(project, 'hard')]) {
      refused(() => fs.readFileSync(p, 'utf8'));
      refused(() => fs.openSync(p, 'r'));
      refused(() => fs.statSync(p));
      expect(fs.existsSync(p), p).toBe(false);
    }
    refused(() => fs.readdirSync(join(project, 'dir')));
  });

  it('writes nothing into a denied location', () => {
    symlinkSync(store, join(project, 'dir'));
    symlinkSync(secret, join(project, 'file'));
    symlinkSync(join(store, 'new.json'), join(project, 'dangling'));
    linkSync(secret, join(project, 'hard'));
    for (const p of ['dir/one.json', 'dir/new.json', 'file', 'dangling', 'hard']) {
      refused(() => fs.writeFileSync(join(project, p), 'x'));
      refused(() => fs.appendFileSync(join(project, p), 'x'));
      refused(() => fs.openSync(join(project, p), 'w'));
    }
    refused(() => fs.mkdirSync(join(project, 'dir', 'sub'), { recursive: true }));
    refused(() => fs.unlinkSync(join(project, 'dir', 'one.json')));
    refused(() => fs.rmSync(join(project, 'dir', 'one.json'), { force: true }));
    writeFileSync(join(project, 'plain'), 'x');
    refused(() => fs.renameSync(join(project, 'plain'), join(project, 'dir', 'one.json')));
    refused(() => fs.copyFileSync(join(project, 'plain'), join(project, 'file')));
    expect(readFileSync(secret, 'utf8')).toBe('kept');
    expect(readdirSync(store)).toEqual(['one.json']);
  });

  it('covers every location, existing or not, and a moved operator directory', () => {
    for (const p of ['.ssh/id', '.netrc', '.config/gh/hosts.yml', '.monomind/dashboard-auth/s'])
      expect(isDeniedPath(join(homedir(), p)), p).toBe(true);
    expect(isDeniedPath(join(homedir(), '.monomind', 'orgrt-operator', '..x'))).toBe(true);
    const moved = join(project, 'moved');
    vi.stubEnv('MONOMIND_ORGRT_OPERATOR_DIR', moved);
    expect(isDeniedPath(join(moved, 'a.json'))).toBe(true);
  });

  it('denies the runtime directory unless it also holds the home or temp directory', () => {
    vi.stubEnv('XDG_RUNTIME_DIR', join(project, 'run'));
    expect(isDeniedPath(join(project, 'run', 'bus'))).toBe(true);
    vi.stubEnv('XDG_RUNTIME_DIR', dirname(homedir()));
    expect(isDeniedPath(join(project, 'f'))).toBe(false);
  });

  it('keeps a dashboard token unread, and nothing else about it', () => {
    const file = join(project, 'dashboard-token');
    fs.writeFileSync(file, 'value');
    expect(fs.existsSync(file)).toBe(true);
    expect(fs.statSync(file).size).toBe(5);
    refused(() => fs.readFileSync(file, 'utf8'));
    symlinkSync(file, join(project, 'note'));
    refused(() => fs.readFileSync(join(project, 'note'), 'utf8'));
    fs.unlinkSync(file);
    expect(existsSync(file)).toBe(false);
  });

  it('behaves as node:fs elsewhere', () => {
    const file = join(project, 'a', 'f');
    fs.mkdirSync(join(project, 'a'), { recursive: true });
    fs.writeFileSync(file, 'longer text', { mode: 0o600 });
    fs.writeFileSync(file, 'one\n');
    fs.appendFileSync(file, 'two\n');
    symlinkSync(file, join(project, 'link'));
    expect(fs.readFileSync(join(project, 'link'), 'utf8')).toBe('one\ntwo\n');
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(() => fs.readFileSync(join(project, 'none'))).toThrow(/ENOENT/);
    expect(() => fs.readFileSync(project)).toThrow(/EISDIR/);
    expect(() => fs.openSync(file, 'wx')).toThrow(/EEXIST/);
    expect(fs.statSync(join(project, 'none'), { throwIfNoEntry: false })).toBeUndefined();
    symlinkSync('loop', join(project, 'loop'));
    expect(fs.existsSync(join(project, 'loop'))).toBe(false);
    fs.rmSync(join(project, 'link'));
    expect(existsSync(file)).toBe(true);
  });
});
