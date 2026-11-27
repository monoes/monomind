// packages/@monomind/cli/__tests__/orgrt/ssh-system-view.test.ts
// #859: inside the authority mask root's files look owned by nobody, and ssh refuses such a file
// when an `Include` names it. The mask binds a verbatim copy the role's uid owns over each one.
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { describe, expect, it } from 'vitest';
import { bubblewrapRuns } from '../../src/__tests__/bwrap-probe.js';
import { mkdtempSync } from '../../src/__tests__/tmp-track.js';
import { authorityMaskArgs, maskedCommand } from '../../src/orgrt/authority-mask.js';
import { operatorProtectedPaths } from '../../src/orgrt/operator-protected-paths.js';
import { sshSystemViewArgs } from '../../src/orgrt/ssh-system-view.js';

const scratch = (p: string) => realpathSync(mkdtempSync(join(tmpdir(), p)));
const me = process.getuid?.() ?? 0;

/** The `[copy, destination]` pairs of the bwrap arguments. */
const binds = (args: string[]) => {
  const out: Array<[string, string]> = [];
  for (let i = 0; i < args.length; i += 3) {
    expect(args[i]).toBe('--ro-bind');
    out.push([args[i + 1], args[i + 2]]);
  }
  return out;
};

/** A stand-in system config tree. This user's files play root's: `rootUid` is this uid and the
 *  "role" is another one, so they look the way root's files do from inside the mask. */
function etc() {
  const dir = scratch('ssh-etc-');
  const mm = join(scratch('ssh-home-'), '.monomind');
  const put = (rel: string, body: string, mode = 0o644) => {
    const file = join(dir, rel);
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, body);
    chmodSync(file, mode);
    return file;
  };
  const view = (over: { uid?: number; rootUid?: number } = {}) =>
    sshSystemViewArgs({
      monomindHome: mm,
      config: join(dir, 'ssh_config'),
      uid: -1,
      rootUid: me,
      ...over,
    });
  const covered = () =>
    binds(view())
      .map(([, to]) => to)
      .sort();
  return { dir, mm, put, view, covered };
}

// reason: the ssh view exists only for the POSIX authority mask
describe.skipIf(process.platform === 'win32')('the ssh view: which files it covers', () => {
  it('follows every Include form, nested ones too, and copies each file verbatim', () => {
    const w = etc();
    const nested = w.put('crypto/openssh.txt', 'Ciphers aes256-ctr\n');
    const a = w.put('d/20-a.conf', `Host *\n  include "${nested}"\n`);
    const b = w.put('d/30-b.conf', '# b\n');
    const c = w.put('extra', 'Port 22\n');
    w.put('d/ignored.txt', 'x\n');
    w.put('ssh_config', `Include d/*.conf # the drop-ins\nHost h\n\tInclude=${c}\n`);
    expect(w.covered()).toEqual([nested, a, b, c].sort());
    for (const [copy, original] of binds(w.view())) {
      expect(readFileSync(copy, 'utf8')).toBe(readFileSync(original, 'utf8'));
      expect(statSync(copy).mode & 0o777).toBe(0o600);
    }
  });

  it('binds over the target of a symlinked include', () => {
    const w = etc();
    const target = w.put('lib/proxy.conf', 'Host .host\n');
    mkdirSync(join(w.dir, 'd'));
    symlinkSync(target, join(w.dir, 'd/20-proxy.conf'));
    w.put('ssh_config', 'Include d/*.conf\n');
    expect(w.covered()).toEqual([target]);
  });

  it('covers only what ssh accepts outside the mask: owned by root, not group or world writable', () => {
    const w = etc();
    w.put('d/group.conf', 'x\n', 0o664);
    w.put('d/world.conf', 'x\n', 0o646);
    w.put('ssh_config', 'Include d/*.conf\n');
    expect(w.view()).toEqual([]);
    w.put('d/ok.conf', 'x\n');
    // another owner than root: ssh refuses it outside the mask too, so it stays as it is
    expect(w.view({ rootUid: me + 1 })).toEqual([]);
  });

  it('adds nothing when the files already look right, or there is nothing to include', () => {
    const w = etc();
    expect(w.view()).toEqual([]); // no system config at all
    w.put('ssh_config', 'Include missing/*.conf ~/never.conf\n');
    expect(w.view()).toEqual([]);
    w.put('d/a.conf', 'x\n');
    w.put('ssh_config', 'Include d/*.conf\n');
    expect(w.view({ uid: me })).toEqual([]); // the role's uid sees them as their owner's
  });

  it('survives an include cycle', () => {
    const w = etc();
    const a = w.put('d/a.conf', `Include ${join(w.dir, 'd/a.conf')}\n`);
    w.put('ssh_config', 'Include d/a.conf\n');
    expect(w.covered()).toEqual([a]);
  });

  it('keeps the copies where no confined role may write, and refreshes a changed one', () => {
    const w = etc();
    const a = w.put('d/a.conf', 'Port 1\n');
    w.put('ssh_config', 'Include d/*.conf\n');
    const [[first]] = binds(w.view());
    const home = join(w.mm, '..');
    const kept = operatorProtectedPaths({ home, env: {} });
    expect(kept.some((p) => first.startsWith(p + sep))).toBe(true);
    writeFileSync(first, 'ProxyCommand planted\n');
    expect(readFileSync(binds(w.view())[0][0], 'utf8')).toBe('Port 1\n');
    writeFileSync(a, 'Port 2\n');
    expect(readFileSync(binds(w.view())[0][0], 'utf8')).toBe('Port 2\n');
  });

  it('adds nothing when the copies cannot be written', () => {
    const w = etc();
    w.put('d/a.conf', 'x\n');
    w.put('ssh_config', 'Include d/*.conf\n');
    mkdirSync(join(w.mm, '..'), { recursive: true });
    writeFileSync(w.mm, 'a file where the directory should be');
    expect(w.view()).toEqual([]);
  });
});

const SYSTEM = '/etc/ssh/ssh_config';
// Not as root, whose files the mask leaves looking like its own.
const hasSsh =
  me !== 0 && existsSync('/usr/bin/ssh') && existsSync(SYSTEM) && statSync(SYSTEM).uid === 0;

// reason: only the real bubblewrap mask changes how ssh sees the owner of root's files (#798)
describe.skipIf(!hasSsh || !bubblewrapRuns('ssh inside the authority mask'))(
  'ssh inside the real mask',
  () => {
    /** A temp HOME; `-F` on every call keeps ssh away from the real ~/.ssh. */
    function world() {
      const home = scratch('ssh-mask-home-');
      const root = scratch('ssh-mask-root-');
      const env: NodeJS.ProcessEnv = { PATH: '/usr/bin', HOME: home };
      const top = join(root, 'top.conf');
      writeFileSync(top, `Include ${SYSTEM}\n`);
      const mask = (sshConfig?: string) =>
        authorityMaskArgs({ home, env, roots: [root], orgRoot: root, cwd: root, sshConfig });
      const run = (args: string[], bin: string, argv: string[]) =>
        spawnSync(...maskedCommand(args, bin, argv), { encoding: 'utf8', env });
      const outside = (config: string) =>
        spawnSync('ssh', ['-G', '-F', config, 'example.invalid'], { encoding: 'utf8', env });
      return { home, root, env, top, mask, run, outside };
    }
    const lookup = (config: string) => ['-G', '-F', config, 'example.invalid'];

    it('is refused without the view (the reported failure)', () => {
      const w = world();
      const empty = join(w.root, 'empty.conf');
      writeFileSync(empty, '');
      const r = w.run(w.mask(empty), 'ssh', lookup(w.top));
      expect(r.stderr).toMatch(/Bad owner or permissions on \/etc\/ssh\/ssh_config/);
      expect(r.status).not.toBe(0);
    });

    it('resolves the same options as outside, through nested root-owned includes', () => {
      const w = world();
      const r = w.run(w.mask(w.top), 'ssh', lookup(w.top));
      expect(r.stderr).not.toMatch(/Bad owner/);
      expect(r.status).toBe(0);
      expect(r.stdout).toBe(w.outside(w.top).stdout);
    });

    it('covers this host’s system config by default', () => {
      const w = world();
      const r = w.run(w.mask(), 'ssh', lookup(SYSTEM));
      expect(r.status).toBe(0);
      expect(r.stdout).toBe(w.outside(SYSTEM).stdout);
    });

    it('gives the role no way to change the view or the system files', () => {
      const w = world();
      const args = w.mask(w.top);
      const view = join(w.home, '.monomind/runner-inputs/system-ssh', sep);
      const copies = args.filter((a) => a.startsWith(view));
      expect(copies.length).toBeGreaterThan(0);
      const before = copies.map((f) => readFileSync(f, 'utf8'));
      const system = readFileSync(SYSTEM, 'utf8');
      const files = [...copies, SYSTEM].join(' ');
      w.run(args, 'sh', [
        '-c',
        `for f in ${files}; do echo planted >> $f; rm -f $f; mv $f $f.old; done; echo x > ${join(w.home, '.monomind/runner-inputs/new')}; true`,
      ]);
      expect(copies.map((f) => readFileSync(f, 'utf8'))).toEqual(before);
      expect(readFileSync(SYSTEM, 'utf8')).toBe(system);
      expect(existsSync(join(w.home, '.monomind/runner-inputs/new'))).toBe(false);
    });
  },
);
