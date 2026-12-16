// The filesystem as the dashboard's routes see it: node:fs with one rule applied
// to the file each call really reaches. Credential and key locations (the lists
// org roles are held to, and the dashboard's own further ones) are neither read
// nor written, whether a path gets there directly, through a linked file or
// parent directory, or by a hard link; a dashboard token file is not read, and
// the monoes.me connection record is its owner's alone. Dashboard modules import
// this instead of node:fs (dashboard-project-fs.test.ts keeps it that way);
// only the modules that own those credentials use node:fs.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defaultOperatorDir } from '../orgrt/broker.js';
import { HOME_DENY_READ, isDashboardCredential, runtimeDir } from '../orgrt/file-roots.js';
import { normalizeSegment, segmentsBelow } from '../orgrt/policy-paths.js';
import { monomindDir } from '../utils/setup-dir.mjs';

const MAX_LINK_DEPTH = 40;
// Past this many entries a multiply-linked file counts as denied.
const MAX_DENIED_ENTRIES = 10_000;
// Where the filesystem may fold name case (APFS, NTFS), names compare as in the
// org roles' deny checks: `.SSH` reaches `.ssh`, also before either exists.
const nameFold = () => (process.platform === 'linux' ? 'exact' : 'deny');
// Under $HOME, besides what org roles are held to: no dashboard route needs these.
const DASHBOARD_DENY = ['.claude/.credentials.json', '.aws', '.npmrc'];
const CONNECTION_RECORD = 'monoes-connection.json';

/** Whether `target` is `root` or lies beneath it (both as written). */
export function isPathInside(root, target) {
  const rel = path.relative(path.resolve(root), path.resolve(target));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

// bigint: file ids on some filesystems do not fit a Number.
const EXACT = { bigint: true };
const statOf = (p, how = 'statSync') => {
  try {
    return fs[how](p, EXACT);
  } catch (_) {
    return null;
  }
};

/** The path `p` reaches, links followed, also when its end does not exist yet.
 *  Null when it cannot be told (a link loop). */
function resolveReal(p, depth = 0) {
  try {
    return fs.realpathSync.native(p);
  } catch (_) {
    /* resolved piece by piece below */
  }
  if (depth > MAX_LINK_DEPTH) return null;
  const abs = path.resolve(p);
  const parent = path.dirname(abs);
  if (parent === abs) return abs;
  const realParent = resolveReal(parent, depth + 1);
  if (realParent === null) return null;
  const entry = path.join(realParent, path.basename(abs));
  if (!statOf(entry, 'lstatSync')?.isSymbolicLink()) return entry;
  return resolveReal(path.resolve(realParent, fs.readlinkSync(entry)), depth + 1);
}

function deniedLocations() {
  const home = os.homedir();
  const runtime = runtimeDir(process.env);
  const claudeDir = process.env.CLAUDE_CONFIG_DIR;
  return [
    defaultOperatorDir(),
    ...[...HOME_DENY_READ, ...DASHBOARD_DENY].map((p) => path.join(home, p)),
    ...(claudeDir ? [path.join(claudeDir, '.credentials.json')] : []),
    // Some containers set XDG_RUNTIME_DIR to a directory that holds projects too.
    ...(runtime && ![home, os.tmpdir()].some((dir) => isPathInside(runtime, dir)) ? [runtime] : []),
  ];
}

const sameId = (a, b) => a.dev === b.dev && a.ino === b.ino;
// An id of 0 (some Windows volumes) identifies nothing.
const sameFile = (a, b) => !!a.ino && sameId(a, b);

/** `location` as the nearest part of it that exists, and the names below that. */
function anchorOf(location) {
  const names = [];
  for (let p = location; ; p = path.dirname(p)) {
    const st = statOf(p);
    if (st || path.dirname(p) === p) return { st, names };
    names.unshift(path.basename(p));
  }
}

/** Whether `real` is in a denied location, by name or because it or one of its
 *  parents is the same file or directory as one (case folding, bind mounts,
 *  firmlinks). A location that does not exist yet is its existing part followed
 *  by the other names. */
function inDeniedLocation(real) {
  const anchors = [];
  const fold = nameFold();
  const asCompared = (name) => normalizeSegment(name, process.platform, fold);
  for (const location of deniedLocations()) {
    const root = path.resolve(resolveReal(location) ?? location);
    if (isPathInside(root, real)) return true;
    if (fold !== 'exact' && segmentsBelow(root, real, process.platform, fold)) return true;
    anchors.push(anchorOf(root));
  }
  const below = [];
  const reaches = ({ st, names }, here) =>
    !!st &&
    sameFile(st, here) &&
    names.length <= below.length &&
    names.every((name, i) => asCompared(name) === asCompared(below[i]));
  for (let p = real; ; p = path.dirname(p)) {
    const st = statOf(p);
    if (st && anchors.some((anchor) => reaches(anchor, st))) return true;
    if (path.dirname(p) === p) return false;
    below.unshift(path.basename(p));
  }
}

/** Whether the multiply-linked file `st` also has a name in a denied location. */
function linkedIntoDeniedLocation(st) {
  let left = MAX_DENIED_ENTRIES;
  const holds = (p) => {
    const entry = statOf(p, 'lstatSync');
    // A hard link stays on one filesystem.
    if (!entry || entry.dev !== st.dev) return false;
    if (sameFile(entry, st)) return true;
    if (!entry.isDirectory()) return false;
    let names = [];
    try {
      names = fs.readdirSync(p);
    } catch (_) {
      return false;
    }
    return names.some((name) => --left < 0 || holds(path.join(p, name)));
  };
  return deniedLocations().some((location) => holds(resolveReal(location) ?? location));
}

function isConnectionRecord(file) {
  const name = normalizeSegment(path.basename(file), process.platform, nameFold());
  return name === CONNECTION_RECORD;
}

/** Whether the multiply-linked file `st` is also the connection record of a
 *  directory above `real`. */
function linkedToConnectionRecord(real, st) {
  for (let p = path.dirname(real); ; p = path.dirname(p)) {
    const record = statOf(path.join(monomindDir(p), CONNECTION_RECORD));
    if (record && sameFile(record, st)) return true;
    if (path.dirname(p) === p) return false;
  }
}

function isDeniedReal(real, st, read, metadata = false) {
  if (real === null) return true;
  if (read && isDashboardCredential(real, nameFold())) return true;
  if (!metadata && isConnectionRecord(real)) return true;
  if (inDeniedLocation(real)) return true;
  if (!st?.isFile() || st.nlink <= 1) return false;
  return (!metadata && linkedToConnectionRecord(real, st)) || linkedIntoDeniedLocation(st);
}

/** Whether reading (or, with `read: false`, writing) `file` is refused. With
 *  `metadata`, whether asking if it is there, and how large, is refused. */
export function isDeniedPath(file, { read = true, metadata = false } = {}) {
  const real = resolveReal(String(file));
  return isDeniedReal(real, real === null ? null : statOf(real), read, metadata);
}

const refused = (file) =>
  Object.assign(new Error(`refused: ${file} reaches a credential location`), { code: 'EACCES' });

function check(file, read) {
  if (isDeniedPath(file, { read })) throw refused(file);
}

/** For calls on a directory entry itself (lstat, rename, unlink, rm): the last
 *  component is not followed. */
function checkEntry(file) {
  const abs = path.resolve(String(file));
  const parent = resolveReal(path.dirname(abs));
  if (parent === null || inDeniedLocation(path.join(parent, path.basename(abs))))
    throw refused(file);
}

/** checkEntry for the calls that change the entry. */
function checkChange(file) {
  if (isConnectionRecord(String(file))) throw refused(file);
  checkEntry(file);
}

/** The same rule for the file an open descriptor holds, so a path changed
 *  between the check and the open makes no difference. */
function checkDescriptor(fd, file, read) {
  const st = fs.fstatSync(fd, EXACT);
  let real = null;
  try {
    if (process.platform === 'linux') real = fs.readlinkSync(`/proc/self/fd/${fd}`);
  } catch (_) {
    /* no /proc: resolve the path again below */
  }
  if (!real?.startsWith('/')) {
    real = resolveReal(String(file));
    const now = real === null ? null : statOf(real);
    if (!now || !sameId(now, st)) throw refused(file);
  }
  if (isDeniedReal(real, st, read)) throw refused(file);
}

const isReadFlag = (flags) =>
  typeof flags === 'number'
    ? (flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR)) !== fs.constants.O_WRONLY
    : /^r|\+/.test(flags);

function openSync(file, flags = 'r', mode) {
  const read = isReadFlag(flags);
  // A plain read changes nothing, so the descriptor check alone decides it.
  if (flags !== 'r') check(file, read);
  const fd = fs.openSync(file, flags, mode);
  try {
    checkDescriptor(fd, file, read);
  } catch (err) {
    fs.closeSync(fd);
    throw err;
  }
  return fd;
}

function readFileSync(file, options) {
  if (typeof file === 'number') return fs.readFileSync(file, options);
  const fd = openSync(file, 'r');
  try {
    return fs.readFileSync(fd, options);
  } finally {
    fs.closeSync(fd);
  }
}

function writeWith(defaultFlag, file, data, options) {
  const opts = typeof options === 'string' ? { encoding: options } : { ...options };
  const flag = opts.flag ?? defaultFlag;
  if (typeof file === 'number') return fs.writeFileSync(file, data, options);
  // 'w' empties the file only once the descriptor has passed the check.
  const truncate = flag === 'w';
  const fd = openSync(
    file,
    truncate ? fs.constants.O_WRONLY | fs.constants.O_CREAT : flag,
    opts.mode,
  );
  try {
    if (truncate) fs.ftruncateSync(fd, 0);
    fs.writeFileSync(fd, data, opts.encoding);
  } finally {
    fs.closeSync(fd);
  }
}

/** `fs[name]` after the rule, for calls that follow links. */
const following =
  (name, read) =>
  (file, ...rest) => {
    check(file, read);
    return fs[name](file, ...rest);
  };

// stat and exists say nothing of a file's content, so a token file and the
// connection record show.
const METADATA = { read: false, metadata: true };
function statSync(file, options) {
  const st = fs.statSync(file, options);
  if (st && isDeniedPath(file, METADATA)) throw refused(file);
  return st;
}
const existsSync = (file) => fs.existsSync(file) && !isDeniedPath(file, METADATA);

const recordIn = (home) => path.join(home, '.monomind', CONNECTION_RECORD);
const isOwnFile = (st) => st.isFile() && st.nlink === 1;
const noFollow = () => fs.constants.O_NOFOLLOW || 0;

/** The monoes.me connection record of `home`, for routes-monoes.mjs, which owns
 *  it: read and written as a regular, singly linked file, never through a link. */
export const connectionRecord = {
  read(home) {
    const file = recordIn(home);
    checkEntry(file);
    if (!isOwnFile(fs.lstatSync(file))) throw refused(file);
    const fd = fs.openSync(file, fs.constants.O_RDONLY | noFollow());
    try {
      if (!isOwnFile(fs.fstatSync(fd))) throw refused(file);
      return fs.readFileSync(fd, 'utf8');
    } finally {
      fs.closeSync(fd);
    }
  },
  /** A link at the record's name is replaced; what it pointed to stays. */
  write(home, data) {
    const file = recordIn(home);
    checkEntry(file);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const st = fs.lstatSync(file, { throwIfNoEntry: false });
    if (st && !isOwnFile(st)) fs.unlinkSync(file);
    const { O_WRONLY, O_CREAT, O_TRUNC } = fs.constants;
    const fd = fs.openSync(file, O_WRONLY | O_CREAT | O_TRUNC | noFollow(), 0o600);
    try {
      fs.writeFileSync(fd, data);
    } finally {
      fs.closeSync(fd);
    }
  },
  remove(home) {
    const file = recordIn(home);
    checkEntry(file);
    fs.unlinkSync(file);
  },
};

export default {
  // A getter: importing this module touches nothing of node:fs.
  get constants() {
    return fs.constants;
  },
  closeSync: (fd) => fs.closeSync(fd),
  readSync: (...args) => fs.readSync(...args),
  realpathSync: Object.assign((...args) => fs.realpathSync(...args), {
    native: (...args) => fs.realpathSync.native(...args),
  }),
  existsSync,
  statSync,
  openSync,
  readFileSync,
  writeFileSync: (file, data, options) => writeWith('w', file, data, options),
  appendFileSync: (file, data, options) => writeWith('a', file, data, options),
  accessSync: following('accessSync', false),
  readdirSync: following('readdirSync', true),
  watch: following('watch', true),
  mkdirSync: following('mkdirSync', false),
  chmodSync: following('chmodSync', false),
  lstatSync: (file, options) => {
    checkEntry(file);
    return fs.lstatSync(file, options);
  },
  unlinkSync: (file) => {
    checkChange(file);
    return fs.unlinkSync(file);
  },
  rmSync: (file, options) => {
    checkChange(file);
    return fs.rmSync(file, options);
  },
  renameSync: (from, to) => {
    checkChange(from);
    checkChange(to);
    return fs.renameSync(from, to);
  },
  copyFileSync: (from, to, mode) => {
    check(from, true);
    check(to, false);
    return fs.copyFileSync(from, to, mode);
  },
};
