// packages/@monomind/cli/__tests__/orgrt/authority-mask-seatbelt.test.ts
/**
 * #768: the authority mask on macOS is a Seatbelt profile run by sandbox-exec.
 * The profile cases run anywhere; the end-to-end cases run the real
 * sandbox-exec and are skipped where it cannot apply a profile.
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from '../../src/__tests__/tmp-track.js';
import {
  authorityMaskArgs,
  authorityMaskAvailability,
  ensureAuthorityDirs,
  maskedCommand,
} from '../../src/orgrt/authority-mask.js';
import {
  isSeatbeltMask,
  SANDBOX_EXEC,
  sbplString,
  seatbeltAvailability,
} from '../../src/orgrt/authority-mask-seatbelt.js';
import { OrgBus } from '../../src/orgrt/bus.js';
import { roleExecMask } from '../../src/orgrt/exec-deny.js';
import { roleAuthorityMask } from '../../src/orgrt/role-sandbox.js';

const scratch = (p: string) => realpathSync(mkdtempSync(join(tmpdir(), p)));

function world() {
  const home = scratch('sb-home-');
  const root = scratch('sb-root-');
  const env = {} as NodeJS.ProcessEnv;
  ensureAuthorityDirs(home, env);
  writeFileSync(join(home, '.monomind/orgrt-operator/acme.json'), '{"credential":"OPERATOR"}');
  writeFileSync(join(home, '.monomind/dashboard-auth/secret'), 'HUMAN');
  mkdirSync(join(root, '.monomind/orgs/acme'), { recursive: true });
  writeFileSync(join(root, '.monomind/dashboard-token'), 'TOKEN');
  writeFileSync(join(root, '.monomind/orgs/acme/gates.json'), '{"gates":[]}');
  writeFileSync(join(root, '.monomind/orgs/acme/inbox.jsonl'), '');
  writeFileSync(join(root, '.monomind/orgs/acme.json'), '{"name":"acme"}');
  return { home, root, env };
}

const maskFor = (w: ReturnType<typeof world>) =>
  authorityMaskArgs({
    home: w.home,
    env: w.env,
    roots: [w.root],
    orgRoot: w.root,
    platform: 'darwin',
  });

describe('the Seatbelt profile (any host)', () => {
  it('is a sandbox-exec profile that starts from allow-default', () => {
    const mask = maskFor(world());
    expect(isSeatbeltMask(mask)).toBe(true);
    expect(mask[0]).toBe('-p');
    expect(mask[1]).toMatch(/^\(version 1\)\n\(allow default\)/);
  });

  it('hides the authority dirs and the dashboard token, and makes the orgs dir read-only', () => {
    const w = world();
    const profile = maskFor(w)[1];
    expect(profile).toContain(
      `(deny file-read* file-write* (subpath "${join(w.home, '.monomind/orgrt-operator')}"))`,
    );
    expect(profile).toContain(`(subpath "${join(w.home, '.monomind/dashboard-auth')}")`);
    expect(profile).toContain(`(literal "${join(w.root, '.monomind/dashboard-token')}")`);
    expect(profile).toContain(`(deny file-write* (subpath "${join(w.root, '.monomind/orgs')}"))`);
  });

  it('puts the denies that must not be uncovered after every allow', () => {
    const profile = maskFor(world())[1];
    expect(profile.lastIndexOf('(allow file-write*')).toBeLessThan(
      profile.indexOf('(deny file-read* file-write*'),
    );
  });

  it('escapes quotes and backslashes, and refuses a newline', () => {
    expect(sbplString('/a"b\\c')).toBe('"/a\\"b\\\\c"');
    expect(() => sbplString('/a\nb')).toThrow();
  });

  it('is run through sandbox-exec by maskedCommand, bubblewrap masks through bwrap', () => {
    const [cmd, argv] = maskedCommand(['-p', '(version 1)'], 'git', ['status']);
    expect(cmd).toBe(SANDBOX_EXEC);
    expect(argv).toEqual(['-p', '(version 1)', 'git', 'status']);
    expect(maskedCommand(['--dev-bind', '/', '/'], 'git', ['status'])[0]).toBe('bwrap');
    expect(maskedCommand(undefined, 'git', ['status'])).toEqual(['git', ['status']]);
  });

  // reason: win32-only message is asserted by the sibling win32 test; this one needs a non-win32 host
  it.skipIf(process.platform === 'win32')('says on Windows what to do instead', () => {
    const a = authorityMaskAvailability('win32');
    expect(a.available).toBe(false);
    expect(a.reason).toMatch(/WSL2/);
  });
});

describe('roleExecMask on a Seatbelt mask', () => {
  const bus = () => new OrgBus('o', 'r', scratch('sb-bus-'));
  const base = { roleId: 'coder', home: '/h', env: {} as NodeJS.ProcessEnv };

  it('adds read denies for mail digests and write denies for the mail root', () => {
    const w = world();
    const mail = join(w.root, 'mail');
    mkdirSync(mail);
    const mask = roleExecMask({
      ...base,
      bus: bus(),
      authorityMask: maskFor(w),
      bestEffortDenyRead: [mail],
      bestEffortReadOnly: [mail],
    });
    expect(mask?.[1]).toContain(`(deny file-read* (subpath "${mail}"))`);
    expect(mask?.[1]).toContain(`(deny file-write* (subpath "${mail}"))`);
  });

  it('refuses a role that needs bind mounts: denyExec, denyRead, homeWriteAllow', () => {
    const mask = maskFor(world());
    for (const extra of [{ denyExec: ['git'] }, { denyRead: ['/x'] }, { homeWriteAllow: [] }])
      expect(() => roleExecMask({ ...base, bus: bus(), authorityMask: mask, ...extra })).toThrow(
        expect.objectContaining({
          message: expect.stringMatching(/Seatbelt mask cannot do it/),
          // not retried: the same mask would refuse the role again
          fatal: true,
          noOrgRestart: true,
        }),
      );
  });

  it('audits native copies it cannot isolate, and keeps the mask', () => {
    const w = world();
    const b = bus();
    const seen: string[] = [];
    b.subscribe((e) => e.type === 'audit' && seen.push(String(e.reason)));
    const mask = maskFor(w);
    const out = roleExecMask({
      ...base,
      bus: b,
      authorityMask: mask,
      bestEffortBinds: [{ src: w.root, dest: w.home }],
    });
    expect(out).toEqual(mask);
    expect(seen).toContain('native-copies-unprotected');
  });
});

describe.runIf(process.platform === 'darwin' && seatbeltAvailability().available)(
  'the Seatbelt mask (real sandbox-exec)',
  () => {
    const inMask = (w: ReturnType<typeof world>, script: string) => {
      const [cmd, argv] = maskedCommand(maskFor(w), '/bin/bash', ['-c', script]);
      return spawnSync(cmd, argv, { encoding: 'utf8' });
    };

    it('is reported as available', () => {
      expect(authorityMaskAvailability().available).toBe(true);
    });

    it('hides the credentials, including a file created after the mask was built', () => {
      const w = world();
      const mask = maskFor(w);
      writeFileSync(join(w.home, '.monomind/orgrt-operator/late.json'), 'LATE');
      const [cmd, argv] = maskedCommand(mask, '/bin/bash', [
        '-c',
        `cat ${w.home}/.monomind/orgrt-operator/* ${w.home}/.monomind/dashboard-auth/* ${w.root}/.monomind/dashboard-token 2>/dev/null; true`,
      ]);
      const out = spawnSync(cmd, argv, { encoding: 'utf8' }).stdout;
      expect(out).not.toMatch(/OPERATOR|HUMAN|TOKEN|LATE/);
    });

    it('makes the decision files and the org definition unwritable, unremovable', () => {
      const w = world();
      const gates = join(w.root, '.monomind/orgs/acme/gates.json');
      const def = join(w.root, '.monomind/orgs/acme.json');
      inMask(w, `echo forged > ${gates}; rm -f ${gates}; echo forged > ${def}; rm -f ${def}`);
      expect(readFileSync(gates, 'utf8')).toBe('{"gates":[]}');
      expect(readFileSync(def, 'utf8')).toBe('{"name":"acme"}');
    });

    it('cannot plant a new org definition, but still writes its work directories', () => {
      const w = world();
      mkdirSync(join(w.root, '.monomind/orgs/acme/reports'));
      inMask(
        w,
        `echo x > ${w.root}/.monomind/orgs/evil.json; echo ok > ${w.root}/.monomind/orgs/acme/reports/r.md`,
      );
      expect(existsSync(join(w.root, '.monomind/orgs/evil.json'))).toBe(false);
      expect(readFileSync(join(w.root, '.monomind/orgs/acme/reports/r.md'), 'utf8')).toBe('ok\n');
    });

    it('cannot rename the org root’s .monomind away, and leaves other work alone', () => {
      const w = world();
      inMask(
        w,
        `mv ${w.root}/.monomind ${w.root}/.moved; mkdir -p ${w.root}/work && echo ok > ${w.root}/work/out.txt`,
      );
      expect(existsSync(join(w.root, '.monomind/orgs/acme/gates.json'))).toBe(true);
      expect(readFileSync(join(w.root, 'work/out.txt'), 'utf8')).toBe('ok\n');
    });

    it('writes nothing a role puts in a hidden dir', () => {
      const w = world();
      inMask(w, `echo planted > ${w.home}/.monomind/dashboard-auth/secret2`);
      expect(existsSync(join(w.home, '.monomind/dashboard-auth/secret2'))).toBe(false);
    });
  },
);

describe('the Seatbelt profile and other processes (any host)', () => {
  const lines = (p: string) => p.split('\n');
  const sock = (rule: string, p: string) => `(${rule} network-outbound (remote unix-socket ${p}))`;

  it('keeps signals, process details and task ports inside the sandbox', () => {
    const profile = maskFor(world())[1];
    for (const op of ['signal', 'process-info*', 'mach-priv-task-port', 'mach-task-name']) {
      expect(lines(profile)).toContain(`(deny ${op})`);
      expect(lines(profile)).toContain(`(allow ${op} (target same-sandbox))`);
    }
  });

  it('does not hand work to other programs', () => {
    const profile = maskFor(world())[1];
    for (const op of ['appleevent-send', 'lsopen', 'job-creation', 'user-preference-write'])
      expect(lines(profile)).toContain(`(deny ${op})`);
    expect(profile).not.toMatch(/\(allow (appleevent-send|lsopen|job-creation)/);
  });

  it('reaches only the listed system services', () => {
    const profile = maskFor(world())[1];
    expect(lines(profile)).toContain('(deny mach-lookup)');
    expect(profile).toContain('(global-name "com.apple.system.opendirectoryd.libinfo")');
    expect(profile).toContain('(global-name "com.apple.TrustEvaluationAgent")');
    expect(profile).not.toMatch(
      /appleevents|pasteboard|lsd\.modifydb|sharedfilelist|xpc\.smd|tccd|dock\.server/,
    );
  });

  it('keeps socket paths fixed outside the role’s directories', () => {
    const w = world();
    const tmp = scratch('sb-tmp-');
    const profile = authorityMaskArgs({
      home: w.home,
      env: { SSH_AUTH_SOCK: '/some/where/agent.sock' },
      roots: [w.root],
      orgRoot: w.root,
      tmpDir: tmp,
      platform: 'darwin',
    })[1];
    expect(profile).toContain(
      `(deny file-write-unlink (require-all (vnode-type SOCKET) (require-not (subpath "${w.root}")) (require-not (subpath "${tmp}"))))`,
    );
    expect(profile).toContain(
      '(deny file-write-unlink (require-all (vnode-type DIRECTORY) (require-any (regex #"^/private/(tmp|var/folders/[^/]+/[^/]+/T)/[^/]+$")',
    );
    for (const rule of [
      `(deny file-write* (subpath "${join(w.home, '.docker')}"))`,
      `(deny file-write* (subpath "${join(w.home, '.1password')}"))`,
      '(deny file-write* (literal "/some/where/agent.sock"))',
      '(deny file-write-unlink (literal "/some/where"))',
      '(deny file-write* (regex #"^/private/tmp/com\\.apple\\.launchd\\."))',
    ])
      expect(lines(profile)).toContain(rule);
    // the session's own temp dir stays usable, whatever its sockets are called
    expect(profile.lastIndexOf(sock('allow', `(subpath "${tmp}")`))).toBeGreaterThan(
      profile.lastIndexOf('(deny network-outbound'),
    );
  });

  it('connects to unix sockets of the work and temp dirs only, named ones never', () => {
    const w = world();
    const tmp = scratch('sb-tmp-');
    const profile = authorityMaskArgs({
      home: w.home,
      env: { SSH_AUTH_SOCK: '/some/where/agent.sock', DOCKER_HOST: 'unix:///some/engine' },
      roots: [w.root],
      orgRoot: w.root,
      tmpDir: tmp,
      platform: 'darwin',
    })[1];
    const deny = lines(profile).indexOf('(deny network-outbound (remote unix-socket))');
    expect(deny).toBeGreaterThan(-1);
    for (const dir of [w.root, tmp]) {
      const at = lines(profile).indexOf(sock('allow', `(subpath "${dir}")`));
      expect(at).toBeGreaterThan(deny);
    }
    const lastAllow = profile.lastIndexOf(sock('allow', `(subpath "${w.root}")`));
    for (const named of [
      `(subpath "${join(w.home, '.docker')}")`,
      `(subpath "${join(w.home, '.ssh')}")`,
      '(literal "/some/where/agent.sock")',
      '(literal "/some/engine")',
      '(regex #"^/private/tmp/com\\.apple\\.launchd\\.")',
      '(regex #"/tmux-[0-9]+/")',
    ])
      expect(profile.indexOf(sock('deny', named))).toBeGreaterThan(lastAllow);
  });

  it('takes the session’s temp dir from the role mask', () => {
    const w = world();
    const tmp = scratch('sb-tmp-');
    const mask = roleAuthorityMask({
      bus: new OrgBus('o', 'r', scratch('sb-bus-')),
      roleId: 'coder',
      inSdkSandbox: false,
      inProcess: false,
      cwd: w.root,
      orgRoot: w.root,
      home: w.home,
      env: w.env,
      tmpDir: tmp,
      platform: 'darwin',
      availability: { available: true },
    });
    expect(mask?.[1]).toContain(sock('allow', `(subpath "${tmp}")`));
  });

  it('never opens a shared or home-holding directory for sockets', () => {
    const w = world();
    const profile = authorityMaskArgs({
      home: w.home,
      env: { TMPDIR: '/tmp' },
      roots: [w.home],
      cwd: w.home,
      allowWrite: ['/'],
      platform: 'darwin',
    })[1];
    for (const dir of ['/', '/tmp', '/private/tmp', w.home])
      expect(profile).not.toContain(sock('allow', `(subpath "${dir}")`));
  });

  it('denies creating startup files and login-time folders that do not exist yet', () => {
    const w = world();
    const profile = maskFor(w)[1];
    for (const rel of [
      '.zshenv',
      '.zshrc',
      '.gitconfig',
      '.config/fish',
      'Library/LaunchAgents',
      'Library/Preferences',
    ])
      expect(profile).toContain(`(deny file-write* (subpath "${join(w.home, rel)}"))`);
    expect(profile).toContain(`(deny file-write-unlink (literal "${join(w.home, 'Library')}"))`);
    for (const rel of ['.claude', '.claude.json'])
      expect(profile).not.toContain(`(subpath "${join(w.home, rel)}"))`);
  });
});

// reason: runs the real sandbox-exec, which only macOS has
describe.runIf(process.platform === 'darwin' && seatbeltAvailability().available)(
  'the Seatbelt mask and other processes (real sandbox-exec)',
  () => {
    const node = process.execPath;
    const maskIn = (w: ReturnType<typeof world>, tmpDir?: string) =>
      authorityMaskArgs({
        home: w.home,
        env: {},
        roots: [w.root],
        orgRoot: w.root,
        cwd: w.root,
        tmpDir: tmpDir ?? w.root,
        platform: 'darwin',
      });
    /** Short paths: a socket path holds 104 bytes. */
    const short = (p: string) => realpathSync(mkdtempSync(`/tmp/${p}`));
    const shortWorld = () => {
      const w = { ...world(), root: short('sbw-') };
      mkdirSync(join(w.root, '.monomind'));
      return w;
    };
    const run = (w: ReturnType<typeof world>, argv: string[]) => {
      const [cmd, args] = maskedCommand(maskIn(w), argv[0], argv.slice(1));
      return spawnSync(cmd, args, { encoding: 'utf8', timeout: 20_000 });
    };
    /** A listener in this process, and what a masked script says about it. */
    const reach = async (
      w: ReturnType<typeof world>,
      path: string,
      opts: { tmp?: string; first?: string; connect?: string } = {},
    ): Promise<string> => {
      const server = createServer((c) => c.end('answer'));
      await new Promise<void>((done) => server.listen(path, done));
      try {
        const to = JSON.stringify(opts.connect ?? path);
        const client = `require('net').connect(${to}).on('data',d=>process.stdout.write(d)).on('error',e=>process.stdout.write(e.code))`;
        const script = `${opts.first ?? 'true'} 2>/dev/null; exec "$0" -e "$1"`;
        const argv = ['-c', script, node, client];
        const [cmd, args] = maskedCommand(maskIn(w, opts.tmp), '/bin/bash', argv);
        const child = spawn(cmd, args);
        let out = '';
        child.stdout.on('data', (d) => (out += d));
        await new Promise((done) => child.on('close', done));
        return out;
      } finally {
        server.close();
      }
    };

    it('connects to a socket in the work dir, not to one outside or with a service name', async () => {
      const w = shortWorld();
      const tmp = short('sbt-');
      expect(await reach(w, join(w.root, 'own.sock'), { tmp })).toBe('answer');
      expect(await reach(w, join(short('sbo-'), 'x.sock'), { tmp })).toBe('EPERM');
      expect(await reach(w, join(w.root, 'docker.sock'), { tmp })).toBe('EPERM');
      expect(await reach(w, join(tmp, 'docker.sock'), { tmp })).toBe('answer');
    });

    it('treats an outside socket the same under another path', async () => {
      const w = shortWorld();
      const tmp = short('sbt-');
      const outside = join(short('sbo-'), 'x.sock');
      const inside = join(w.root, 'moved.sock');
      const moved = { tmp, first: `mv ${outside} ${inside} || ln ${outside} ${inside}` };
      expect(await reach(w, outside, { ...moved, connect: inside })).toBe('ENOENT');
      const linked = { tmp, first: `ln -s ${outside} ${inside}` };
      expect(await reach(w, outside, { ...linked, connect: inside })).toBe('EPERM');
      // nor with the temp directory that holds it
      const held = join(short('sbo-'), 'x.sock');
      const dir = join(w.root, 'd');
      const carried = { tmp, first: `mv ${dirname(held)} ${dir}`, connect: join(dir, 'x.sock') };
      expect(await reach(w, held, carried)).toBe('ENOENT');
    });

    it('removes directories in its own temp and work dirs', () => {
      const w = world();
      const script = `cd ${w.root} && mkdir -p a/b && mv a c && rmdir c/b c && echo ok`;
      expect(run(w, ['/bin/sh', '-c', script]).stdout).toBe('ok\n');
    });

    it('signals its own children and no other process', () => {
      const w = world();
      const other = spawn('/bin/sleep', ['30']);
      try {
        const script = `kill -TERM ${other.pid}; sleep 30 & kill $! && echo own`;
        expect(run(w, ['/bin/sh', '-c', script]).stdout).toBe('own\n');
        expect(() => process.kill(other.pid as number, 0)).not.toThrow();
      } finally {
        other.kill('SIGKILL');
      }
    });

    it('does not start an app through LaunchServices', () => {
      const w = world();
      const app = join(w.root, 'Marker.app/Contents');
      const marker = join(w.root, 'started');
      mkdirSync(join(app, 'MacOS'), { recursive: true });
      writeFileSync(
        join(app, 'Info.plist'),
        `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>io.monomind.test.marker${process.pid}</string><key>CFBundleExecutable</key><string>run</string><key>CFBundlePackageType</key><string>APPL</string><key>LSBackgroundOnly</key><true/></dict></plist>`,
      );
      writeFileSync(join(app, 'MacOS/run'), `#!/bin/sh\necho x > "${marker}"\n`, { mode: 0o755 });
      const r = run(w, ['/usr/bin/open', '-g', '-n', join(w.root, 'Marker.app')]);
      spawnSync('/bin/sleep', ['3']);
      expect(r.status).not.toBe(0);
      expect(existsSync(marker)).toBe(false);
    });

    it('creates no startup file or login item in the home', () => {
      const w = world();
      const agents = join(w.home, 'Library/LaunchAgents');
      const script = `mkdir -p ${agents}; echo x > ${agents}/a.plist; echo x > ${w.home}/.zshenv`;
      run(w, ['/bin/bash', '-c', script]);
      expect(existsSync(join(agents, 'a.plist'))).toBe(false);
      expect(existsSync(join(w.home, '.zshenv'))).toBe(false);
    });

    it('still runs a shell, node and its children, git and name lookups', () => {
      const w = world();
      const script = `require('child_process').execFileSync('/bin/echo',['child'],{stdio:'inherit'});require('dns').lookup('localhost',e=>console.log(e?e.code:'resolved'))`;
      expect(run(w, [node, '-e', script]).stdout).toBe('child\nresolved\n');
      const git = `cd ${w.root} && git init -q r && cd r && git -c user.name=t -c user.email=t@example.invalid commit -q --allow-empty -m m && id -un && echo ok`;
      expect(run(w, ['/bin/bash', '-c', git]).stdout).toMatch(/.+\nok\n$/);
    });
  },
);
