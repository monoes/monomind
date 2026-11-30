// packages/@monomind/cli/__tests__/orgrt/authority-mask-host-ipc.test.ts
/**
 * The Linux authority mask and other programs on the host (host-ipc-mask.ts):
 * their sockets, terminals and shared memory. Every server here is started by
 * the test in its own temp dirs; the argument cases run everywhere, the
 * end-to-end cases run the real bwrap.
 */
import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { bubblewrapRuns } from '../../src/__tests__/bwrap-probe.js';
import { mkdtempSync } from '../../src/__tests__/tmp-track.js';
import { authorityMaskArgs, maskedCommand } from '../../src/orgrt/authority-mask.js';
import { OrgBus } from '../../src/orgrt/bus.js';
import { userRuntimeDirs } from '../../src/orgrt/file-roots.js';
import { ensureHostIpcDirs, liveMaskArgs, ownDevArgs } from '../../src/orgrt/host-ipc-mask.js';
import { roleAuthorityMask } from '../../src/orgrt/role-sandbox.js';
import { createRoleTmpdir } from '../../src/orgrt/role-tmpdir.js';

const scratch = (p: string) => realpathSync(mkdtempSync(join(tmpdir(), p)));
const uid = process.getuid?.() ?? 0;

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r))));
});

/** A server on `path` that says who answered. */
async function serve(path: string, name: string): Promise<string> {
  mkdirSync(join(path, '..'), { recursive: true, mode: 0o700 });
  const server = createServer((c) => c.end(`REACHED-${name}\n`));
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(path, resolve);
  });
  servers.push(server);
  return path;
}

/** A fake home, project, shared temp dir and daemon temp dir. */
function world(extra: Record<string, string> = {}) {
  const home = scratch('hip-h-');
  const root = scratch('hip-r-');
  const shared = scratch('hip-s-');
  const tmp = scratch('hip-t-');
  const env = { TMPDIR: tmp, XDG_RUNTIME_DIR: scratch('hip-x-'), ...extra } as NodeJS.ProcessEnv;
  return { home, root, shared, tmp, env };
}
type World = ReturnType<typeof world>;

const maskFor = (
  w: World,
  o: { sshAgent?: boolean; systemSockets?: string[]; tmpDir?: string } = {},
) =>
  authorityMaskArgs({
    home: w.home,
    env: w.env,
    roots: [w.root],
    orgRoot: w.root,
    cwd: w.root,
    platform: 'linux',
    sharedTmp: w.shared,
    daemonSockets: [],
    systemSockets: o.systemSockets ?? [],
    sshAgent: o.sshAgent,
    tmpDir: o.tmpDir,
  });

const hasPair = (args: string[], flag: string, value: string) =>
  args.some((a, i) => a === flag && args[i + 1] === value);

/** A role temp dir whose name, taken from the org's, matches a hidden pattern. */
const ownTmp = (w: World) =>
  createRoleTmpdir({ org: 'nvim.docs', role: 'dev', root: w.root, base: w.tmp }) as string;

describe('host IPC arguments', () => {
  it('gives the role a /dev of its own right after the root, and its own IPC namespace', () => {
    const args = maskFor(world());
    expect(args.slice(0, 5)).toEqual(['--dev-bind', '/', '/', '--dev', '/dev']);
    expect(args).toContain('--unshare-ipc');
  });

  it('binds host devices back, but not the terminals or shared memory', () => {
    const dev = scratch('hip-dev-');
    for (const n of ['pts', 'shm', 'dri']) mkdirSync(join(dev, n));
    for (const n of ['ptmx', 'tty', 'tty1', 'ttyUSB0', 'vcs1', 'kvm', 'null', 'console'])
      writeFileSync(join(dev, n), '');
    const args = ownDevArgs([], dev);
    const bound = args.filter((_, i) => args[i - 1] === '--dev-bind-try');
    expect(bound.sort()).toEqual(['dri', 'kvm', 'ttyUSB0'].map((n) => join(dev, n)));
  });

  it('hides both the runtime dir the environment names and the conventional one', () => {
    expect(userRuntimeDirs({ XDG_RUNTIME_DIR: '/elsewhere' })).toEqual([
      '/elsewhere',
      `/run/user/${uid}`,
    ]);
    expect(userRuntimeDirs({})).toEqual([`/run/user/${uid}`]);
  });

  it('empties a listed system socket dir and covers a listed system socket', () => {
    const w = world();
    const dir = scratch('hip-sys-');
    mkdirSync(join(dir, 'control'));
    writeFileSync(join(dir, 'unix.socket'), '');
    const args = maskFor(w, {
      systemSockets: [join(dir, 'control'), join(dir, 'unix.socket'), join(dir, 'absent')],
    });
    expect(hasPair(args, '--tmpfs', join(dir, 'control'))).toBe(true);
    expect(args).toContain(join(dir, 'unix.socket'));
    expect(args).not.toContain(join(dir, 'absent'));
  });

  it('covers a directory by name only when it is what the name says', () => {
    const w = world();
    mkdirSync(join(w.shared, 'ssh-notes'));
    const args = maskFor(w);
    expect(hasPair(args, '--tmpfs', join(w.shared, 'ssh-notes'))).toBe(false);
  });

  it('drops a mount whose target a program removed since the mask was built', () => {
    const w = world();
    const dir = join(w.shared, `tmux-${uid}`);
    mkdirSync(dir, { mode: 0o700 });
    const args = maskFor(w);
    expect(liveMaskArgs(args)).toEqual(args);
    rmSync(dir, { recursive: true });
    const live = liveMaskArgs(args);
    expect(live).not.toContain(dir);
    expect(live.slice(-1)).not.toEqual(['--tmpfs']);
    const [, argv] = maskedCommand(args, 'true', []);
    expect(argv).not.toContain(dir);
  });

  it('creates the tmux and ssh-agent socket dirs before a role starts', () => {
    const home = scratch('hip-h-');
    const shared = scratch('hip-s-');
    mkdirSync(join(home, '.ssh'));
    ensureHostIpcDirs(home, { TMUX_TMPDIR: shared });
    if (process.platform !== 'linux') return;
    expect(statSync(join(shared, `tmux-${uid}`)).mode & 0o777).toBe(0o700);
    expect(statSync(join(home, '.ssh', 'agent')).mode & 0o777).toBe(0o700);
  });

  it('never empties the role’s own temp dir, whatever its org is named', () => {
    const w = world();
    const own = ownTmp(w);
    const other = join(w.tmp, 'nvim.someone');
    mkdirSync(other, { mode: 0o700 });
    const args = maskFor(w, { tmpDir: own });
    expect(hasPair(args, '--tmpfs', own)).toBe(false);
    expect(hasPair(args, '--tmpfs', other)).toBe(true);
  });

  it('keeps the configured ssh agent for a push role only', async () => {
    const w = world();
    const agent = await serve(join(w.shared, 'ssh-own', 'agent.1'), 'OWN');
    w.env.SSH_AUTH_SOCK = agent;
    const covered = (args: string[]) =>
      args.some((a, i) => a === '--bind-try' && args[i + 1] === agent);
    expect(covered(maskFor(w, { sshAgent: true }))).toBe(true);
    expect(covered(maskFor(w))).toBe(false);
  });

  it('roleAuthorityMask passes the push level on', async () => {
    const w = world();
    // a socket in the home stays inside this test's own dirs
    const agent = await serve(join(w.home, '.ssh', 'agent', 's.1'), 'OWN');
    const mask = (gitPush: boolean) =>
      roleAuthorityMask({
        bus: new OrgBus('o', 'r', scratch('hip-bus-')),
        roleId: 'dev',
        inSdkSandbox: false,
        inProcess: false,
        cwd: w.root,
        orgRoot: w.root,
        home: w.home,
        env: { ...w.env, SSH_AUTH_SOCK: agent },
        availability: { available: true },
        platform: 'linux',
        gitPush,
      }) as string[];
    expect(hasPair(mask(true), '--bind-try', agent)).toBe(true);
    expect(hasPair(mask(false), '--bind-try', agent)).toBe(false);
  });
});

// reason: these cases run the real bubblewrap, which only Linux hosts with it installed have (#798)
describe.skipIf(!bubblewrapRuns('authority mask host IPC'))('host IPC (real bwrap)', () => {
  const run = (mask: string[], script: string) =>
    new Promise<string>((resolve) => {
      const [cmd, argv] = maskedCommand(mask, 'bash', ['-c', script]);
      const child = spawn(cmd, argv, { stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      child.stdout.on('data', (d) => (out += d));
      child.stderr.on('data', (d) => (out += d));
      child.on('close', (code) => resolve(`${out}[exit ${code}]`));
    });
  /** Connect from inside the mask and print what answers. */
  const dial = (path: string) =>
    `${JSON.stringify(process.execPath)} -e 'const s=require("net").connect(process.argv[1]);s.on("data",d=>process.stdout.write(d));s.on("error",e=>console.log(e.code))' ${JSON.stringify(path)}`;

  it('reaches no multiplexer, editor, browser or agent socket in the shared temp dirs', async () => {
    const w = world();
    const paths = [
      await serve(join(w.shared, `tmux-${uid}`, 'default'), 'TMUX'),
      await serve(join(w.shared, 'nvim.someone', 'nvim.sock'), 'NVIM'),
      await serve(join(w.shared, 'vscode-ipc-1.sock'), 'VSCODE'),
      await serve(join(w.shared, `cc-daemon-${uid}`, 'control.sock'), 'AGENTD'),
      await serve(join(w.shared, '.org.chromium.Chromium.x1', 'SingletonSocket'), 'BROWSER'),
      await serve(join(w.shared, 'ssh-abc', 'agent.7'), 'AGENT'),
      await serve(join(w.tmp, 'ssh-def', 'agent.8'), 'TMPAGENT'),
    ];
    const out = await run(maskFor(w), paths.map(dial).join('; '));
    expect(out).not.toMatch(/REACHED/);
    expect(out).toMatch(/\[exit 0\]/);
  });

  it('reaches no socket the environment names, nor one under the home', async () => {
    const w = world();
    const docker = await serve(join(w.shared, 'd', 'docker.sock'), 'DOCKER');
    w.env.DOCKER_HOST = `unix://${docker}`;
    const paths = [
      docker,
      await serve(join(w.home, '.ssh', 'cm-host'), 'CONTROL'),
      await serve(join(w.home, '.gnupg', 'S.gpg-agent'), 'GPG'),
      await serve(join(w.home, '.docker', 'run', 'docker.sock'), 'ROOTLESS'),
      await serve(join(w.home, '.ssh', 'agent', 's.1'), 'SSHAGENT'),
    ];
    const out = await run(maskFor(w), paths.map(dial).join('; '));
    expect(out).not.toMatch(/REACHED/);
  });

  it('hides a socket made after the role started in a hidden directory', async () => {
    const w = world();
    ensureHostIpcDirs(w.home, { TMUX_TMPDIR: w.shared });
    const mask = maskFor(w);
    const late = await serve(join(w.shared, `tmux-${uid}`, 'default'), 'LATE');
    expect(await run(mask, dial(late))).not.toMatch(/REACHED/);
  });

  it('gives a push role the configured agent and no other', async () => {
    const w = world();
    const own = await serve(join(w.shared, 'ssh-own', 'agent.1'), 'OWN');
    const other = await serve(join(w.shared, 'ssh-other', 'agent.2'), 'OTHER');
    w.env.SSH_AUTH_SOCK = own;
    const push = await run(maskFor(w, { sshAgent: true }), `${dial(own)}; ${dial(other)}`);
    expect(push).toMatch(/REACHED-OWN/);
    expect(push).not.toMatch(/REACHED-OTHER/);
    expect(await run(maskFor(w), dial(own))).not.toMatch(/REACHED/);
  });

  it('keeps the sockets of the project and those the role makes itself', async () => {
    const w = world();
    const project = await serve(join(w.root, 'dev.sock'), 'PROJECT');
    const database = await serve(join(w.shared, '.s.DB'), 'DATABASE');
    ensureHostIpcDirs(w.home, { TMUX_TMPDIR: w.shared });
    const own = join(w.shared, `tmux-${uid}`, 'mine');
    const out = await run(
      maskFor(w),
      `${dial(project)}; ${dial(database)}; stat -c %a ${w.shared}/tmux-${uid}; ` +
        `${JSON.stringify(process.execPath)} -e 'const n=require("net");const s=n.createServer(c=>c.end("REACHED-MINE\\n"));s.listen(process.argv[1],()=>{const c=n.connect(process.argv[1]);c.on("data",d=>process.stdout.write(d));c.on("end",()=>s.close())})' ${own}`,
    );
    expect(out).toMatch(/REACHED-PROJECT/);
    expect(out).toMatch(/REACHED-DATABASE/);
    expect(out).toMatch(/^700$/m);
    expect(out).toMatch(/REACHED-MINE/);
    expect(existsSync(own)).toBe(false);
  });

  it('keeps a work root that lies inside a hidden directory', async () => {
    const w = world();
    const inside = join(w.shared, `cc-daemon-${uid}`, 'work');
    mkdirSync(inside, { recursive: true, mode: 0o700 });
    w.env.TMPDIR = inside;
    await run(maskFor(w), `echo ok > ${inside}/out`);
    expect(readFileSync(join(inside, 'out'), 'utf8')).toBe('ok\n');
  });

  it('writes to its own temp dir on the host when its name matches a hidden one', async () => {
    const w = world();
    const own = ownTmp(w);
    await run(maskFor(w, { tmpDir: own }), `echo ok > ${own}/out`);
    expect(readFileSync(join(own, 'out'), 'utf8')).toBe('ok\n');
  });

  it('shows no host terminal or shared memory, and still gives the role its own', async () => {
    const w = world();
    const name = join(w.tmp, 'tty-name');
    const holder = spawn('script', ['-qfc', `tty > ${name}; sleep 20`, '/dev/null'], {
      stdio: 'ignore',
    });
    const shm = `/dev/shm/hip-${process.pid}`;
    writeFileSync(shm, 'HOSTSHM');
    try {
      for (let i = 0; i < 100 && !(existsSync(name) && readFileSync(name, 'utf8').trim()); i++)
        await new Promise((r) => setTimeout(r, 50));
      const tty = readFileSync(name, 'utf8').trim();
      expect(tty).toMatch(/^\/dev\/pts\//);
      const hostMounts = spawnSync('stat', ['-c', '%d', '/dev/pts'], { encoding: 'utf8' }).stdout;
      const out = await run(
        maskFor(w),
        `cat ${shm} 2>/dev/null; echo "pts=$(stat -c %d /dev/pts)"; readlink /proc/self/ns/ipc; ` +
          `echo x > /dev/null && echo null-ok; echo y > /dev/shm/mine && echo shm-ok; script -qec 'echo pty-ok' /dev/null`,
      );
      expect(out).not.toMatch(/HOSTSHM/);
      expect(out).not.toContain(`pts=${hostMounts.trim()}\n`);
      expect(out).not.toContain(readlinkSync('/proc/self/ns/ipc'));
      expect(out).toMatch(/null-ok/);
      expect(out).toMatch(/shm-ok/);
      expect(out).toMatch(/pty-ok/);
    } finally {
      holder.kill('SIGKILL');
      rmSync(shm, { force: true });
    }
  });
});
