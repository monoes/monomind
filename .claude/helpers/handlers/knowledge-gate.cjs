'use strict';
// Which retrieved excerpts the prompt hook may put in front of the model,
// decided after the relevance floor (#900): text from the instruction files
// Claude Code already loads is left out, an excerpt goes in once per session,
// and a share of sessions (the holdout) gets none, so a later comparison can
// measure injection against memory off. route-handler.cjs applies these.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const pickCore = require('./pick-core.cjs');

// Claude Code loads these into every session itself.
const INSTRUCTION_FILES = ['CLAUDE.md', 'CLAUDE.local.md'];
// Bounds of the record of excerpts already injected.
const SEEN_SESSIONS = 20;
const SEEN_KEYS = 200;

/** A hit whose source is one of the instruction files. */
function fromInstructionFile(hit) {
  const file = hit && hit.metadata && hit.metadata.filePath;
  return !!file && INSTRUCTION_FILES.indexOf(path.basename(String(file))) !== -1;
}

/**
 * 'off' when this session is held out: MONOMIND_SECOND_BRAIN=off, or the
 * session id hashes into the `holdout` share (0 to 1) of second-brain.json.
 * The assignment is stable for a session. Without a session id: 'on'.
 */
function arm(conf, sessionId) {
  if (String(process.env.MONOMIND_SECOND_BRAIN || '').toLowerCase() === 'off') return 'off';
  const share = Number(conf && conf.holdout);
  if (!(share > 0) || !sessionId) return 'on';
  const point = crypto.createHash('sha256').update(String(sessionId)).digest().readUInt32BE(0) / 0x100000000;
  return point < Math.min(share, 1) ? 'off' : 'on';
}

const seenFile = (cwd) => path.join(cwd, '.monomind', 'metrics', 'second-brain-seen.json');

function readSeen(cwd) {
  try {
    const data = JSON.parse(fs.readFileSync(seenFile(cwd), 'utf-8'));
    return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
  } catch (_) {
    return {};
  }
}

/** `hits` without those already injected in this session. */
function unseen(cwd, sessionId, hits) {
  const sid = pickCore.safeSessionId(sessionId);
  if (!sid) return hits;
  const keys = readSeen(cwd)[sid];
  if (!Array.isArray(keys)) return hits;
  return hits.filter(function(h) { return keys.indexOf(String(h.key)) === -1; });
}

/** Note `hits` as injected in this session (in the holdout too: what it would have injected). */
function remember(cwd, sessionId, hits) {
  const sid = pickCore.safeSessionId(sessionId);
  if (!sid || !hits.length) return;
  try {
    const seen = readSeen(cwd);
    const keys = (Array.isArray(seen[sid]) ? seen[sid] : []).concat(hits.map(function(h) { return String(h.key); }));
    delete seen[sid];
    seen[sid] = keys.slice(-SEEN_KEYS);
    const sessions = Object.keys(seen);
    for (let i = 0; i < sessions.length - SEEN_SESSIONS; i++) delete seen[sessions[i]];
    fs.mkdirSync(path.dirname(seenFile(cwd)), { recursive: true });
    fs.writeFileSync(seenFile(cwd), JSON.stringify(seen), 'utf-8');
  } catch (_) { /* the record is best effort */ }
}

/** Tokens of printed text, as the gate reports them (characters / 4). */
function tokens(text) {
  return Math.ceil(String(text || '').length / 4);
}

module.exports = {
  INSTRUCTION_FILES: INSTRUCTION_FILES,
  fromInstructionFile: fromInstructionFile,
  arm: arm,
  unseen: unseen,
  remember: remember,
  tokens: tokens,
};
