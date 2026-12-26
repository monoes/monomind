#!/usr/bin/env node
/**
 * Release lock: at most one release org run per clone at a time.
 *
 * Several Claude sessions can work in the same clone (the main checkout and
 * its worktrees) and each may start `org run release`. release-captain takes
 * this lock before PREFLIGHT and releases it at the end of the run (GO or
 * NO-GO); a second run finds it held and ends without doing anything.
 *
 * The lock is an atomic `mkdir` of `<lock root>/<repo>-<hash>.lock`, where the
 * hash is of the clone's git common dir (`git rev-parse --git-common-dir`),
 * which every worktree of the clone shares. The lock root is
 * `~/.monomind/release-locks` (override: --lock-root or
 * MONOMIND_RELEASE_LOCK_ROOT), not the git common dir itself, because
 * release-captain runs with `policy.git: read`, where `.git` is read-only.
 * `info.json` inside it records run id, pid, host, start time and the git
 * common dir.
 *
 * A held lock is taken over at once only on positive evidence that its holder
 * is gone:
 *   - it is older than --max-age-hours (default 12);
 *   - it was taken before the machine last booted;
 *   - its pid is not running, or now names another process (checked only from
 *     the pid namespace it was recorded in; an org role's sandbox has its own
 *     and cannot see it);
 *   - its org run ended: runtime.json still names that run, not 'running', or the
 *     run's own bus.jsonl records org-stopped (runtime.json is replaced by the next run).
 * A quiet heartbeat (the run's bus.jsonl unchanged for --heartbeat-minutes,
 * default 30) is not such evidence: after a host sleep every heartbeat is old.
 * acquire then watches for 25 s awake, for a new heartbeat or a beat on the
 * lock directory (the holder's daemon touches it every 10 s), and takes over
 * only if none comes; status reports such a lock as held. A wedged holder that
 * still beats is recovered with `release --force`: its daemon then stops the
 * run at its next beat. A lock freed or ended during a watch is taken.
 * Takeover is serialized by a second `mkdir` (`<lock>.break`), so two
 * contenders can never both remove the stale lock and both win.
 *
 * Usage:
 *   node scripts/release-lock.mjs acquire [--runtime <org runtime.json>] [--run <id>] [--pid <n>]
 *   node scripts/release-lock.mjs release [--runtime <org runtime.json>] [--run <id>] [--force]
 *   node scripts/release-lock.mjs status
 * Common options: --lock-root <dir>, --max-age-hours <n>, --heartbeat-minutes <n>.
 * --runtime takes run id and daemon pid from an org's runtime.json (e.g.
 * .monomind/orgs/release/runtime.json) and uses <org dir>/<run>/bus.jsonl as
 * heartbeat; --run defaults to $MONOMIND_ORG_RUN, then to runtime.json's run.
 *
 * Exit: 0 acquired / released / free (or stale) on status; 3 held by another
 * run; 2 usage or git error.
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir, hostname } from 'node:os';
import { basename, dirname, join } from 'node:path';

const HELD = 3;
const USAGE = 2;
/** A lock or break dir with no info.json yet is being created, unless older than this. */
const CREATING_MS = 60_000;
/** How long a quiet holder is watched: more than two of its 10 s beats. */
const GRACE_STEPS = 25;
const STEP_MS = 1_000;
/** A step this much longer than asked means this process was suspended. */
const SLEPT_MS = 5_000;
/** In the run directory: the run released its own lock. */
const RELEASED_MARKER = 'release-lock-released';
/** In the run directory: `release --force` took the lock away from this run. */
const FORCED_MARKER = 'release-lock-forced';

function parseArgs(argv) {
  const [cmd, ...rest] = argv;
  const opts = {};
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '--force') opts.force = true;
    else if (a.startsWith('--') && i + 1 < rest.length) opts[a.slice(2)] = rest[++i];
    else throw new Error(`unknown argument: ${a}`);
  }
  return { cmd, opts };
}

const readText = (p) => {
  try {
    return readFileSync(p, 'utf8').trim();
  } catch {
    return undefined;
  }
};
const readJson = (p) => {
  try {
    return JSON.parse(readFileSync(p, 'utf8'));
  } catch {
    return undefined;
  }
};
const mtimeMs = (p) => {
  try {
    return statSync(p).mtimeMs;
  } catch {
    return undefined;
  }
};
/** This process's pid namespace. A platform without them (macOS) has one per
 *  host, named after it: without a name the dead-holder check never ran there,
 *  and a crashed run's lock held for max-age-hours (#798). */
const pidNamespace = () => {
  if (process.platform !== 'linux') return `host:${hostname()}`;
  try {
    return readlinkSync('/proc/self/ns/pid');
  } catch {
    return undefined;
  }
};
const bootId = () => readText('/proc/sys/kernel/random/boot_id');

/** The error code of kill(pid, 0); undefined when the pid answers. */
function signalError(pid) {
  try {
    process.kill(pid, 0);
  } catch (e) {
    return e.code;
  }
}
/** Whether this pid namespace sees the pid at all, whoever owns it. */
const alive = (pid) => [undefined, 'EPERM'].includes(signalError(pid));

/** The kernel start time of a process, in the form run-liveness.ts records. */
function startId(pid) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const start = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[22 - 3];
    if (start) return `linux:${bootId() ?? ''}:${start}`;
  } catch {
    /* no procfs (macOS) or the process is gone */
  }
  if (process.platform === 'win32') return undefined;
  try {
    const out = execFileSync('ps', ['-p', String(pid), '-o', 'lstart='], {
      encoding: 'utf8',
      timeout: 1000,
      stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...process.env, LC_ALL: 'C', LANG: 'C', TZ: 'UTC' },
    }).trim();
    return out ? `ps:${out}` : undefined;
  } catch {
    return undefined;
  }
}

/** True only when both identities were read the same way and differ. */
function reused(recorded, pid) {
  const now = recorded && startId(pid);
  const kind = (id) => id.slice(0, id.indexOf(':'));
  if (!now || kind(now) !== kind(recorded) || now === recorded) return false;
  // A boot id missing on one side leaves the start time to compare.
  const [a, b] = [recorded.split(':'), now.split(':')];
  return !(kind(now) === 'linux' && (!a[1] || !b[1]) && a[2] === b[2]);
}

function lockPath(opts) {
  const common = realpathSync(
    execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim(),
  );
  const root =
    opts['lock-root'] ??
    process.env.MONOMIND_RELEASE_LOCK_ROOT ??
    join(homedir(), '.monomind', 'release-locks');
  const hash = createHash('sha256').update(common).digest('hex').slice(0, 16);
  return { common, root, dir: join(root, `${basename(dirname(common))}-${hash}.lock`) };
}

/** Who this invocation acts for: run id, pid, and the org files that prove liveness. */
function identity(opts) {
  const runtime = opts.runtime ? readJson(opts.runtime) : undefined;
  if (opts.runtime && !runtime) throw new Error(`cannot read ${opts.runtime}`);
  const run = opts.run || process.env.MONOMIND_ORG_RUN || runtime?.run;
  const sameRun = runtime && runtime.run === run;
  const pid = Number(opts.pid ?? (sameRun ? runtime.pid : process.ppid));
  const out = { run: run || `manual-${hostname()}-${pid}`, pid };
  if (sameRun) {
    out.runtimeFile = opts.runtime;
    out.heartbeat = join(dirname(opts.runtime), run, 'bus.jsonl');
  }
  return out;
}

/** Positive evidence that the holder is gone, or undefined while it may still be running. */
function goneReason(info, lockDir, opts) {
  const now = Date.now();
  if (!info) {
    const m = mtimeMs(lockDir);
    return m !== undefined && now - m > CREATING_MS ? 'no info.json' : undefined;
  }
  const maxAgeH = Number(opts['max-age-hours'] ?? 12);
  if (now - Date.parse(info.startedAt) > maxAgeH * 3600_000) return `older than ${maxAgeH}h`;
  if (info.bootId && bootId() && info.bootId !== bootId()) return 'the machine rebooted since';
  if (info.pidNamespace && info.pidNamespace === pidNamespace()) {
    if (!alive(info.pid)) return `pid ${info.pid} is not running`;
    // Another user's process is not the holder when no start identity says
    // otherwise, as run-liveness.ts has it.
    const anothers = !info.pidStart && signalError(info.pid) === 'EPERM';
    if (anothers || reused(info.pidStart, info.pid))
      return `pid ${info.pid} now belongs to another process`;
  }
  if (info.runtimeFile) {
    const rt = readJson(info.runtimeFile);
    if (rt && rt.run === info.run && rt.status !== 'running') return `its run ended: ${rt.status}`;
  }
  if (info.heartbeat && endedInBus(info.heartbeat, Date.parse(info.startedAt)))
    return 'its run ended: org-stopped';
  return undefined;
}

/** Why the holder looks dead by its heartbeat alone. After a sleep every
 *  holder does, so this only starts a watch. */
function quietReason(info, opts) {
  if (!info?.heartbeat) return undefined;
  const limit = Number(opts['heartbeat-minutes'] ?? 30);
  const m = mtimeMs(info.heartbeat);
  if (m === undefined) return `${info.heartbeat} is gone`;
  const quiet = Math.floor((Date.now() - m) / 60_000);
  return quiet >= limit ? `no activity in ${info.heartbeat} for ${quiet} min` : undefined;
}

const beats = (info, lockDir) => `${mtimeMs(info.heartbeat)} ${mtimeMs(lockDir)}`;

/** True when no heartbeat came during a whole grace that this process was awake
 *  for. It counts steps, not clock time, and starts over after a sleep. */
function stayedQuiet(info, lockDir) {
  const flag = new Int32Array(new SharedArrayBuffer(4));
  const seen = beats(info, lockDir);
  for (let step = 0; step < GRACE_STEPS; ) {
    const before = Date.now();
    Atomics.wait(flag, 0, 0, STEP_MS);
    if (beats(info, lockDir) !== seen) return false;
    step = Date.now() - before > STEP_MS + SLEPT_MS ? 0 : step + 1;
  }
  return true;
}

/**
 * True when the run's own bus log ends with an org-stopped event. runtime.json
 * is per org, so a later run replaces it and the holder's end state is lost;
 * the bus log is per run and says how that run ended. An org-stopped older
 * than `since` (the lock's start) is from before the run was resumed.
 */
function endedInBus(file, since) {
  try {
    const tail = readFileSync(file, 'utf8').slice(-65536);
    return tail
      .split('\n')
      .reverse()
      .some((l) => {
        if (!l.includes('"reason":"org-stopped"')) return false;
        const ts = Number(/"ts":(\d+)/.exec(l)?.[1]);
        return !(ts < since);
      });
  } catch {
    return false;
  }
}

const describe = (info) =>
  `run ${info.run} (pid ${info.pid} on ${info.host}, since ${info.startedAt})`;

/** One mkdir attempt; true when this process now holds the lock. */
function tryCreate(lock, me) {
  try {
    mkdirSync(lock.dir);
  } catch (e) {
    if (e.code === 'EEXIST') return false;
    throw e;
  }
  const pidVisible = alive(me.pid);
  const info = {
    ...me,
    pidStart: pidVisible ? startId(me.pid) : undefined,
    host: hostname(),
    startedAt: new Date().toISOString(),
    gitCommonDir: lock.common,
    bootId: bootId(),
    // Only a pid this namespace can see is ever checked for liveness.
    pidNamespace: pidVisible ? pidNamespace() : undefined,
  };
  const tmp = join(lock.dir, `info.json.${process.pid}.tmp`);
  writeFileSync(tmp, `${JSON.stringify(info, null, 2)}\n`);
  renameSync(tmp, join(lock.dir, 'info.json'));
  // A resumed run holds again: its earlier release says nothing any more.
  markReleased(info, false);
  mark(info, FORCED_MARKER, false);
  return true;
}

/** Leaves or removes a note to the holder's daemon in its run directory. */
function mark(info, name, set) {
  if (!info?.heartbeat) return;
  const marker = join(dirname(info.heartbeat), name);
  try {
    if (set) writeFileSync(marker, `${new Date().toISOString()}\n`);
    else rmSync(marker, { force: true });
  } catch {
    /* a read-only run directory: the daemon then reads a later holder as a takeover */
  }
}
/** Tells the run's own daemon that a later holder is no takeover. */
const markReleased = (info, released) => mark(info, RELEASED_MARKER, released);

/** Removes the lock if it is still the same stale one; serialized by <lock>.break.
 *  `unbeaten` is what a quiet holder was watched not to move. */
function breakStale(lock, seen, opts, unbeaten) {
  const brk = `${lock.dir}.break`;
  try {
    mkdirSync(brk);
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    const m = mtimeMs(brk);
    if (m !== undefined && Date.now() - m > CREATING_MS)
      rmSync(brk, { recursive: true, force: true });
    return false;
  }
  try {
    const now = readJson(join(lock.dir, 'info.json'));
    const same = now?.run === seen?.run && now?.startedAt === seen?.startedAt;
    const quiet = unbeaten !== undefined && beats(now ?? {}, lock.dir) === unbeaten;
    if (!same || !(quiet || goneReason(now, lock.dir, opts))) return false;
    const grave = `${lock.dir}.stale-${Date.now()}-${process.pid}`;
    renameSync(lock.dir, grave);
    rmSync(grave, { recursive: true, force: true });
    return true;
  } finally {
    rmSync(brk, { recursive: true, force: true });
  }
}

function acquire(opts) {
  const lock = lockPath(opts);
  const me = identity(opts);
  mkdirSync(lock.root, { recursive: true });
  for (let attempt = 0; attempt < 3; attempt++) {
    if (tryCreate(lock, me)) {
      console.log(
        `release lock acquired: ${describe(readJson(join(lock.dir, 'info.json')))} at ${lock.dir}`,
      );
      return 0;
    }
    const info = readJson(join(lock.dir, 'info.json'));
    if (info?.run === me.run) {
      console.log(`release lock already held by this run: ${describe(info)}`);
      return 0;
    }
    let reason = goneReason(info, lock.dir, opts);
    let unbeaten;
    const quiet = reason ? undefined : quietReason(info, opts);
    if (quiet) {
      console.log(`release lock: ${quiet}; watching ${GRACE_STEPS} s for a heartbeat`);
      // Read before breakStale takes `<lock>.break`, which changes no watched time.
      const seen = beats(info, lock.dir);
      if (stayedQuiet(info, lock.dir)) [reason, unbeaten] = [quiet, seen];
      else {
        const now = readJson(join(lock.dir, 'info.json'));
        // Freed or changed hands during the watch: look again.
        if (now?.run !== info.run || now?.startedAt !== info.startedAt) continue;
        reason = goneReason(now, lock.dir, opts); // its run may have ended meanwhile
      }
    }
    if (!reason) {
      console.log(
        info
          ? `release already in progress by ${describe(info)}`
          : `release already in progress (lock ${lock.dir} is being created)`,
      );
      return HELD;
    }
    if (breakStale(lock, info, opts, unbeaten))
      console.log(`release lock: took over stale lock of run ${info?.run ?? '?'} (${reason})`);
  }
  console.log(`release already in progress (lock ${lock.dir} changed hands while acquiring)`);
  return HELD;
}

function release(opts) {
  const lock = lockPath(opts);
  const info = readJson(join(lock.dir, 'info.json'));
  if (mtimeMs(lock.dir) === undefined) {
    console.log('release lock is not held');
    return 0;
  }
  const me = identity(opts);
  if (!opts.force && info?.run !== me.run) {
    console.log(
      `release lock is held by ${info ? describe(info) : 'an unknown run'}, not run ${me.run}; not released (use --force to override)`,
    );
    return HELD;
  }
  const grave = `${lock.dir}.released-${Date.now()}-${process.pid}`;
  if (info?.run === me.run) markReleased(info, true);
  // The owner's daemon stops its run at its next beat.
  if (opts.force) mark(info, FORCED_MARKER, true);
  renameSync(lock.dir, grave);
  rmSync(grave, { recursive: true, force: true });
  console.log(`release lock released${info ? `: ${describe(info)}` : ''}`);
  return 0;
}

function status(opts) {
  const lock = lockPath(opts);
  if (mtimeMs(lock.dir) === undefined) {
    console.log(`free (${lock.dir})`);
    return 0;
  }
  const info = readJson(join(lock.dir, 'info.json'));
  const reason = goneReason(info, lock.dir, opts);
  if (reason) {
    console.log(`stale: run ${info?.run ?? '?'} (${reason}); the next acquire takes it over`);
    return 0;
  }
  const quiet = quietReason(info, opts);
  console.log(
    info
      ? `held by ${describe(info)}${quiet ? `; ${quiet}, the next acquire watches it` : ''}`
      : `held (lock ${lock.dir} is being created)`,
  );
  return HELD;
}

function main(argv) {
  try {
    const { cmd, opts } = parseArgs(argv);
    const run = { acquire, release, status }[cmd];
    if (!run) throw new Error('usage: release-lock.mjs acquire|release|status [options]');
    return run(opts);
  } catch (e) {
    console.error(`release-lock: ${e.message}`);
    return USAGE;
  }
}

process.exit(main(process.argv.slice(2)));
