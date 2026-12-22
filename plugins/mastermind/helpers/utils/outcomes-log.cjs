'use strict';
// .monomind/route-outcomes.jsonl, shared by every session of the project:
// appends, outcome joins and rotation. Only the holder of its lock writes it,
// so a rewrite never drops another writer's line. A writer that cannot get the
// lock parks its change as one file in route-outcomes.pending/ and the next
// holder applies it (#864). The CLI's monovector/route-outcomes.ts follows the
// same rules.

const { monomindDir } = require('./setup-dir.cjs');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const fsHelpers = require('./fs-helpers.cjs');

var MAX_OUTCOMES_BYTES = 512 * 1024;
var KEEP_OUTCOMES = 500;
var MAX_JOIN_BYTES = 2 * 1024 * 1024;
// The lock is held for milliseconds; one older than LOCK_STALE_MS whose holder
// process is gone is broken; a holder that is alive but descheduled under load
// keeps it (its mtime is refreshed).
var LOCK_WAIT_MS = 5000;
var LOCK_STALE_MS = 10000;

function outcomesFile(CWD) { return path.join(monomindDir(CWD), 'route-outcomes.jsonl'); }
function pendingDir(file) { return path.join(path.dirname(file), 'route-outcomes.pending'); }

/** A lock past LOCK_STALE_MS whose holder pid is still alive is a slow holder
 *  (descheduled under load), not an abandoned lock: breaking it would let two
 *  processes rewrite the file at once and drop a record. Refresh its mtime so
 *  claimLock leaves it alone; a dead or unreadable holder is still broken.
 *  It is refreshed from half of LOCK_STALE_MS: claimLock checks the age again
 *  afterwards, and a lock that crosses LOCK_STALE_MS in between would be
 *  broken although its holder is alive. */
function keepLiveLock(lock) {
  try {
    if (Date.now() - fs.statSync(lock).mtimeMs < LOCK_STALE_MS / 2) return;
    var pid = Number(fs.readFileSync(lock, 'utf-8'));
    if (!pid || pid === process.pid) return;
    process.kill(pid, 0);
    var now = new Date();
    fs.utimesSync(lock, now, now);
  } catch (e) { /* gone, dead holder (ESRCH) or unreadable: let claimLock decide */ }
}

/** Replace `file` with `text` only if it still has `size` bytes, i.e. nothing
 *  was appended since it was read (an older writer that appends unlocked). */
function rewriteIfUnchanged(file, size, text) {
  if (fs.statSync(file).size !== size) return false;
  fsHelpers.atomicWriteFileSync(file, text, 'utf-8');
  return true;
}

/** Run `fn(locked)` holding route-outcomes.jsonl.lock, waiting up to
 *  LOCK_WAIT_MS. `locked` is false when the wait ran out: `fn` must then park
 *  its change instead of writing the file. */
function withOutcomesLock(file, fn) {
  var lock = file + '.lock';
  var deadline = Date.now() + LOCK_WAIT_MS;
  keepLiveLock(lock);
  var locked = fsHelpers.claimLock(lock, LOCK_STALE_MS, 3);
  while (!locked && Date.now() < deadline) {
    fsHelpers.sleepSync(2 + Math.floor(Math.random() * 4));
    keepLiveLock(lock);
    locked = fsHelpers.claimLock(lock, LOCK_STALE_MS, 3);
  }
  try {
    return fn(locked);
  } finally {
    if (locked) fsHelpers.releaseLock(lock);
  }
}

function appendLine(file, rec) {
  fs.appendFileSync(file, JSON.stringify(rec) + '\n', 'utf-8');
}

/** Merge `patch` into the last record with `routeId`, never overwriting a
 *  field that is already set. Lock holder only. True when a record changed,
 *  null when the file grew meanwhile and nothing was written. */
function patchRecord(file, routeId, patch) {
  try {
    if (fs.statSync(file).size > MAX_JOIN_BYTES) return false;
    var raw = fs.readFileSync(file, 'utf-8');
    var lines = raw.split('\n').filter(Boolean);
    for (var i = lines.length - 1; i >= 0; i--) {
      var rec;
      try { rec = JSON.parse(lines[i]); } catch (e) { continue; }
      if (rec.routeId !== routeId) continue;
      var changed = false;
      Object.keys(patch).forEach(function (k) {
        if (patch[k] !== undefined && patch[k] !== null && rec[k] === undefined) { rec[k] = patch[k]; changed = true; }
      });
      if (!changed) return false;
      lines[i] = JSON.stringify(rec);
      return rewriteIfUnchanged(file, Buffer.byteLength(raw), lines.join('\n') + '\n') || null;
    }
  } catch (e) { /* no outcomes yet */ }
  return false;
}

/** Leave a change for the next lock holder: `{append: record}` or
 *  `{routeId, patch}`. The name sorts by the time it was made. */
function park(file, change) {
  var name = Date.now() + '-' + process.pid + '-' + crypto.randomBytes(4).toString('hex') + '.json';
  fsHelpers.atomicWriteFileSync(path.join(pendingDir(file), name), JSON.stringify(change), 'utf-8');
}

/** Apply the parked changes, oldest first. Lock holder only. A change is
 *  removed once applied: a crash in between repeats it rather than loses it. */
function applyPending(file) {
  var dir = pendingDir(file);
  fsHelpers.cleanEntries(dir, function (n) { return n.endsWith('.json'); }).sort().forEach(function (n) {
    var parked = path.join(dir, n);
    try {
      var change = JSON.parse(fs.readFileSync(parked, 'utf-8'));
      if (change.append) appendLine(file, change.append);
      else if (patchRecord(file, change.routeId, change.patch) === null) return;
      fs.unlinkSync(parked);
    } catch (e) { /* stays parked for the next holder */ }
  });
}

/** Past MAX_OUTCOMES_BYTES keep the newest KEEP_OUTCOMES lines, at most half
 *  the byte cap. Lock holder only. */
function rotate(file) {
  try {
    if (fs.statSync(file).size <= MAX_OUTCOMES_BYTES) return;
    var raw = fs.readFileSync(file, 'utf-8');
    var lines = raw.split('\n').filter(Boolean).slice(-KEEP_OUTCOMES);
    var bytes = 0;
    var from = lines.length;
    while (from > 0 && bytes + Buffer.byteLength(lines[from - 1]) + 1 <= MAX_OUTCOMES_BYTES / 2) {
      bytes += Buffer.byteLength(lines[--from]) + 1;
    }
    rewriteIfUnchanged(file, Buffer.byteLength(raw), lines.slice(from).join('\n') + '\n');
  } catch (e) { /* rotation is best effort */ }
}

/** Append one record, then rotate. */
function appendOutcome(CWD, rec) {
  var file = outcomesFile(CWD);
  withOutcomesLock(file, function (locked) {
    if (!locked) { park(file, { append: rec }); return; }
    applyPending(file);
    appendLine(file, rec);
    rotate(file);
  });
}

/** Merge `patch` into the route-outcomes record with `routeId` (see
 *  patchRecord). True when a record changed now; a join that has to wait for
 *  the next lock holder answers false. */
function joinOutcome(CWD, routeId, patch) {
  if (!routeId) return false;
  var file = outcomesFile(CWD);
  return withOutcomesLock(file, function (locked) {
    if (locked) {
      applyPending(file);
      var changed = patchRecord(file, routeId, patch);
      if (changed !== null) return changed;
    }
    try { park(file, { routeId: routeId, patch: patch }); } catch (e) { /* a hook must not fail on a join */ }
    return false;
  });
}

module.exports = { appendOutcome: appendOutcome, joinOutcome: joinOutcome };
