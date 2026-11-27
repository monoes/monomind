// packages/@monomind/cli/src/orgrt/authority-mask-seatbelt-ipc.ts
/**
 * The macOS mask's rules about other processes (authority-mask-seatbelt.ts has
 * the file rules). The profile starts from `(allow default)`, so each class
 * below is denied by name and then opened as far as a role needs it:
 *   - signals, process details and task ports: the role's own processes only;
 *   - Apple events, LaunchServices opens, launchd jobs and preference writes:
 *     none;
 *   - Mach services: only MACH_SERVICES;
 *   - unix sockets: the role's work directories, name resolution, syslog and
 *     the mesh hub, but not the ssh agent, container, tmux or editor sockets
 *     named below; and the session's own temp directory. Seatbelt matches a
 *     socket by its path, so the named locations are not writable and other
 *     sockets cannot be renamed.
 * Not covered: files (apart from the paths the mask denies), TCP/UDP, the
 * listed keychain services, control of launchd jobs that already exist, the
 * arguments and environment of other processes of the user, and moving a
 * directory that holds another program's socket from elsewhere than the top of
 * a temp dir or the named locations. A Seatbelt profile does not
 * filter the launchd and sysctl calls behind the middle two
 * (doc/concepts/org-runtime.md).
 */
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, sep } from 'node:path';
import { realPath } from './policy-paths.js';

/** A path as an SBPL string literal. */
export function sbplString(p: string): string {
  if (/[\0\n\r]/.test(p)) throw new Error(`cannot put ${JSON.stringify(p)} in a sandbox profile`);
  return `"${p.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/** The system services a command-line tool needs: user and group lookup,
 *  logging, notifications, the temp-dir helper, TLS trust, the keychain (where
 *  runner CLIs and git keep their logins), network configuration, preference
 *  reads, file watching, fonts and the read-only application database. A
 *  headless Chrome also needs the window server and the LaunchServices daemon
 *  (opening apps stays denied by `lsopen`). */
export const MACH_SERVICES = [
  'com.apple.system.opendirectoryd.libinfo',
  'com.apple.system.opendirectoryd.membership',
  'com.apple.system.logger',
  'com.apple.system.notification_center',
  'com.apple.logd',
  'com.apple.logd.events',
  'com.apple.diagnosticd',
  'com.apple.bsd.dirhelper',
  'com.apple.trustd',
  'com.apple.trustd.agent',
  'com.apple.TrustEvaluationAgent',
  'com.apple.ocspd',
  'com.apple.SecurityServer',
  'com.apple.securityd.xpc',
  'com.apple.SystemConfiguration.configd',
  'com.apple.SystemConfiguration.DNSConfiguration',
  'com.apple.dnssd.service',
  'com.apple.cfprefsd.agent',
  'com.apple.cfprefsd.daemon',
  'com.apple.CoreServices.coreservicesd',
  'com.apple.lsd.mapdb',
  'com.apple.FSEvents',
  'com.apple.fonts',
  'com.apple.FontObjectsServer',
  'com.apple.PowerManagement.control',
  // headless Chrome
  'com.apple.windowserver.active',
  'com.apple.coreservices.launchservicesd',
];

/** A headless Chrome's processes find each other by a name that ends in the
 *  parent's pid. */
const MACH_SERVICE_PATTERNS = [
  '^(com\\.google\\.Chrome|org\\.chromium\\.Chromium)[A-Za-z0-9._-]*\\.MachPortRendezvousServer\\.[0-9]+$',
];

/** Under $HOME: where ssh agents and container engines keep their sockets. */
const HOME_SOCKET_DIRS = [
  '.ssh',
  '.docker',
  '.colima',
  '.orbstack',
  '.rd',
  '.lima',
  '.local/share/containers',
  'Library/Containers/com.docker.docker',
  '.1password',
  'Library/Group Containers/2BUA8C4S2C.com.1password',
];

const TEMP = '^/private/(tmp|var/folders/[^/]+/[^/]+/T)';

/** Sockets recognised by their path: the login session's ssh agent, an
 *  ssh-agent's default location, tmux servers, container engines and editor
 *  control sockets. `moved` is what must not be written or renamed for the
 *  path to keep matching. */
const NAMED_SOCKETS: Array<{ socket: string; moved: string }> = [
  {
    socket: '^/private/tmp/com\\.apple\\.launchd\\.',
    moved: '^/private/tmp/com\\.apple\\.launchd\\.',
  },
  { socket: '/ssh-[^/]*/agent\\.[0-9]+$', moved: `${TEMP}/ssh-[^/]+(/|$)` },
  { socket: '/tmux-[0-9]+/', moved: `${TEMP}/tmux-[0-9]+(/|$)` },
  {
    socket: '/(docker|podman|containerd)[^/]*\\.sock$',
    moved: '/(docker|podman|containerd)[^/]*\\.sock$',
  },
  { socket: '/podman/', moved: `${TEMP}/podman(/|$)` },
  { socket: '/vscode-[^/]*\\.sock$', moved: '/vscode-[^/]*\\.sock$' },
];

/** Environment variables of the daemon that name a socket. */
const SOCKET_VARS = ['SSH_AUTH_SOCK', 'DOCKER_HOST', 'CONTAINER_HOST'];

/** Directories every process of the user shares: never opened for sockets. */
const SHARED_DIRS = ['/tmp', '/var/tmp', '/private/tmp', '/private/var/tmp'];

export interface IpcContext {
  home: string;
  env: NodeJS.ProcessEnv;
  /** The directories the role works in (cwd, org root, signed allowWrite). */
  workDirs: Array<string | undefined>;
  /** The role session's own TMPDIR; without one, the daemon's. */
  tmpDir?: string;
}

const holds = (t: string, d: string) => d === t || d.startsWith(t.endsWith(sep) ? t : t + sep);

/** `dirs`, resolved, without any that is shared by the user's processes or
 *  holds the home: those are never opened for sockets. */
function ownDirs(ctx: IpcContext, dirs: Array<string | undefined>): string[] {
  const wide = [ctx.home, ...SHARED_DIRS].map(realPath);
  const real = dirs.filter((d): d is string => !!d && isAbsolute(d)).map(realPath);
  return [...new Set(real)].filter((d) => !wide.some((w) => holds(d, w)));
}

/** `p`'s parent directories, up to but not including `stop` or the root. */
function parents(p: string, stop?: string): string[] {
  const out: string[] = [];
  for (let d = dirname(p); d !== stop && d !== dirname(d); d = dirname(d)) out.push(d);
  return out;
}

const literal = (p: string) => `(literal ${sbplString(p)})`;
const subpath = (p: string) => `(subpath ${sbplString(p)})`;

export function seatbeltIpcRules(ctx: IpcContext): string[] {
  const ownOnly = ['signal', 'process-info*', 'mach-priv-task-port', 'mach-task-name'];
  const socket = (rule: 'allow' | 'deny', path: string) =>
    `(${rule} network-outbound (remote unix-socket ${path}))`;
  const meshDir = ctx.env.MONOMIND_MESH_DIR || join(ctx.home, '.monomind', 'mesh');
  const daemonTmp = ctx.env.TMPDIR || tmpdir();
  const sessionTmp = ownDirs(ctx, [ctx.tmpDir]);
  const dirs = ownDirs(ctx, [...ctx.workDirs, ctx.tmpDir || daemonTmp]);
  const home = realPath(ctx.home);
  const homeSockets = HOME_SOCKET_DIRS.map((d) => realPath(join(home, d)));
  const named = [
    ...new Set(
      SOCKET_VARS.map((v) => ctx.env[v]?.replace(/^unix:\/\//, ''))
        .filter((p): p is string => !!p && isAbsolute(p))
        .map(realPath),
    ),
  ];
  // the directories programs make for their sockets directly in a temp dir
  const tmpRegex = realPath(daemonTmp).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const tempChildren = [
    `${TEMP}/[^/]+$`,
    ...(tmpRegex.includes('"') ? [] : [`^${tmpRegex}/[^/]+$`]),
  ]
    .map((r) => `(regex #"${r}")`)
    .join(' ');
  // renaming one of these would give a named socket another path
  const pinned = [
    ...homeSockets.flatMap((d) => parents(d, home)),
    ...named.flatMap((p) => parents(p)),
    realPath(daemonTmp),
    dirname(realPath(daemonTmp)),
  ];
  const elsewhere = dirs.map((d) => `(require-not ${subpath(d)})`).join(' ');
  return [
    ...ownOnly.flatMap((op) => [`(deny ${op})`, `(allow ${op} (target same-sandbox))`]),
    '(deny appleevent-send)',
    '(deny lsopen)',
    '(deny job-creation)',
    '(deny user-preference-write)',
    '(deny mach-lookup)',
    ...MACH_SERVICES.map((s) => `(allow mach-lookup (global-name ${sbplString(s)}))`),
    ...MACH_SERVICE_PATTERNS.map((p) => `(allow mach-lookup (global-name-regex #"${p}"))`),
    '(deny network-outbound (remote unix-socket))',
    ...[
      '/private/var/run/mDNSResponder',
      '/private/var/run/syslog',
      realPath(join(meshDir, 'hub.sock')),
    ].map((p) => socket('allow', `(path-literal ${sbplString(p)})`)),
    ...dirs.map((d) => socket('allow', subpath(d))),
    // after every allow: a work directory does not uncover these
    ...homeSockets.map((d) => socket('deny', subpath(d))),
    ...named.map((p) => socket('deny', literal(p))),
    ...NAMED_SOCKETS.map((n) => socket('deny', `(regex #"${n.socket}")`)),
    // ... nor can they be renamed to a path that is allowed
    dirs.length
      ? `(deny file-write-unlink (require-all (vnode-type SOCKET) ${elsewhere}))`
      : '(deny file-write-unlink (vnode-type SOCKET))',
    `(deny file-write-unlink (require-all (vnode-type DIRECTORY) (require-any ${tempChildren}) ${elsewhere}))`,
    ...homeSockets.map((d) => `(deny file-write* ${subpath(d)})`),
    ...named.map((p) => `(deny file-write* ${literal(p)})`),
    ...NAMED_SOCKETS.map((n) => `(deny file-write* (regex #"${n.moved}"))`),
    ...[...new Set(pinned)].map((d) => `(deny file-write-unlink ${literal(d)})`),
    // the session's own temp directory, whatever its sockets are called
    ...sessionTmp.flatMap((d) => [
      `(allow file-write* ${subpath(d)})`,
      socket('allow', subpath(d)),
    ]),
  ];
}
