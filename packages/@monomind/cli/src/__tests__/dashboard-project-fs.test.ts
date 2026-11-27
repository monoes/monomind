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
  statSync,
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

// reason: creates symlinks (extra privileges on Windows) and hard links, and checks POSIX file modes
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

  describe('credentials only the dashboard is kept from', () => {
    const planted = ['.claude/.credentials.json', '.aws/credentials', '.npmrc'];
    let home: string;
    beforeEach(() => {
      // A home of this block's own: nothing below touches another one.
      home = tmp('dash-fs-home-', homedir());
      vi.stubEnv('HOME', home);
      expect(homedir()).toBe(home);
      for (const p of planted) {
        mkdirSync(dirname(join(home, p)), { recursive: true });
        writeFileSync(join(home, p), 'kept');
      }
    });
    afterEach(() => rmSync(home, { recursive: true, force: true }));

    it.each(planted)('neither reads nor writes %s, however it is reached', (p) => {
      const file = join(homedir(), p);
      symlinkSync(file, join(project, 'file'));
      symlinkSync(dirname(file), join(project, 'dir'));
      linkSync(file, join(project, 'hard'));
      const through = join(project, 'dir', p.split('/').pop() as string);
      for (const at of [file, join(project, 'file'), through, join(project, 'hard')]) {
        refused(() => fs.readFileSync(at, 'utf8'));
        refused(() => fs.writeFileSync(at, 'x'));
        expect(fs.existsSync(at), at).toBe(false);
      }
      expect(readFileSync(file, 'utf8')).toBe('kept');
    });

    it('covers the target of a linked one, and a moved Claude directory', () => {
      const target = join(project, 'dotfiles-npmrc');
      writeFileSync(target, 'kept');
      rmSync(join(homedir(), '.npmrc'));
      symlinkSync(target, join(homedir(), '.npmrc'));
      refused(() => fs.readFileSync(target, 'utf8'));
      vi.stubEnv('CLAUDE_CONFIG_DIR', join(project, 'claude'));
      expect(isDeniedPath(join(project, 'claude', '.credentials.json'))).toBe(true);
      expect(isDeniedPath(join(project, 'claude', 'projects', 'a.jsonl'))).toBe(false);
    });

    it('leaves the rest of the Claude directory, and a project .npmrc, as they were', () => {
      for (const p of ['.claude/projects/a/s.jsonl', '.claude/settings.json'])
        expect(isDeniedPath(join(homedir(), p)), p).toBe(false);
      expect(isDeniedPath(join(project, '.npmrc'))).toBe(false);
    });

    it('is not part of what org roles are held to', async () => {
      const { HOME_DENY_READ } = await import('../orgrt/file-roots.js');
      expect(HOME_DENY_READ).not.toContain('.npmrc');
    });
  });

  describe('the monoes.me connection record', () => {
    const record = () => join(project, '.monomind', 'monoes-connection.json');
    beforeEach(() => {
      mkdirSync(join(project, '.monomind'), { recursive: true });
      writeFileSync(record(), 'kept');
    });

    it('is kept from general reads and writes, however it is reached', () => {
      symlinkSync(record(), join(project, 'note'));
      symlinkSync(join(project, '.monomind'), join(project, 'dir'));
      linkSync(record(), join(project, '.monomind', 'second'));
      for (const p of [
        record(),
        join(project, 'note'),
        join(project, 'dir', 'monoes-connection.json'),
        join(project, '.monomind', 'second'),
      ]) {
        refused(() => fs.readFileSync(p, 'utf8'));
        refused(() => fs.writeFileSync(p, 'x'));
      }
      refused(() => fs.unlinkSync(record()));
      refused(() => fs.renameSync(record(), join(project, 'moved')));
      refused(() => fs.copyFileSync(record(), join(project, 'copy')));
      expect(fs.existsSync(record())).toBe(true);
      expect(fs.statSync(record()).size).toBe(4);
      expect(readFileSync(record(), 'utf8')).toBe('kept');
    });

    it('is read, written and removed by its owner as a regular file', async () => {
      const { connectionRecord } = await import('../ui/project-fs.mjs' as string);
      expect(connectionRecord.read(project)).toBe('kept');
      rmSync(record());
      connectionRecord.write(project, 'new');
      expect(readFileSync(record(), 'utf8')).toBe('new');
      expect(statSync(record()).mode & 0o777).toBe(0o600);
      connectionRecord.remove(project);
      expect(existsSync(record())).toBe(false);
      expect(() => connectionRecord.read(project)).toThrow(/ENOENT/);
    });

    it.each(['link', 'hard'] as const)('is not read or written through a %s', async (kind) => {
      const { connectionRecord } = await import('../ui/project-fs.mjs' as string);
      const target = join(project, 'target');
      writeFileSync(target, 'kept');
      rmSync(record());
      (kind === 'link' ? symlinkSync : linkSync)(target, record());
      refused(() => connectionRecord.read(project));
      connectionRecord.write(project, 'new');
      expect(readFileSync(target, 'utf8')).toBe('kept');
      expect(connectionRecord.read(project)).toBe('new');
    });

    it('is not written into a denied location', async () => {
      const { connectionRecord } = await import('../ui/project-fs.mjs' as string);
      rmSync(join(project, '.monomind'), { recursive: true });
      symlinkSync(store, join(project, '.monomind'));
      refused(() => connectionRecord.write(project, 'new'));
      expect(readdirSync(store)).toEqual(['one.json']);
    });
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
