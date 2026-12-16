'use strict';
// What has already been put in front of the model in a session, so it is said
// once. One file per kind: .monomind/metrics/<name>-seen.json. SessionStart
// with source "compact" forgets the session, as compaction removed the text.

const { monomindDir } = require('./setup-dir.cjs');
const fs = require('fs');
const path = require('path');
const { safeSessionId } = require('../handlers/pick-core.cjs');
const { atomicWriteFileSync } = require('./fs-helpers.cjs');

// Bounds of each record.
const SEEN_SESSIONS = 20;
const SEEN_KEYS = 200;

const seenFile = (cwd, name) => path.join(monomindDir(cwd), 'metrics', name + '-seen.json');

function readSeen(cwd, name) {
  try {
    const data = JSON.parse(fs.readFileSync(seenFile(cwd, name), 'utf-8'));
    return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
  } catch (_) {
    return {};
  }
}

function writeSeen(cwd, name, seen) {
  fs.mkdirSync(path.dirname(seenFile(cwd, name)), { recursive: true });
  atomicWriteFileSync(seenFile(cwd, name), JSON.stringify(seen));
}

/** The `keys` not yet noted for this session (all of them without a session id). */
function unseen(cwd, name, sessionId, keys) {
  const sid = safeSessionId(sessionId);
  const known = sid && readSeen(cwd, name)[sid];
  return Array.isArray(known) ? keys.filter((k) => known.indexOf(String(k)) === -1) : keys;
}

function remember(cwd, name, sessionId, keys) {
  const sid = safeSessionId(sessionId);
  if (!sid || !keys.length) return;
  try {
    const seen = readSeen(cwd, name);
    const all = (Array.isArray(seen[sid]) ? seen[sid] : []).concat(keys.map(String));
    delete seen[sid];
    seen[sid] = all.slice(-SEEN_KEYS);
    const sessions = Object.keys(seen);
    for (let i = 0; i < sessions.length - SEEN_SESSIONS; i++) delete seen[sessions[i]];
    writeSeen(cwd, name, seen);
  } catch (_) { /* the record is best effort */ }
}

function forget(cwd, name, sessionId) {
  const sid = safeSessionId(sessionId);
  if (!sid) return;
  try {
    const seen = readSeen(cwd, name);
    if (!seen[sid]) return;
    delete seen[sid];
    writeSeen(cwd, name, seen);
  } catch (_) { /* the record is best effort */ }
}

module.exports = { unseen: unseen, remember: remember, forget: forget };
