'use strict';
// Which retrieved excerpts the prompt hook may put in front of the model,
// decided after the relevance floor (#900): text from the instruction files
// Claude Code already loads is left out, an excerpt goes in once per session,
// and a share of sessions (the holdout) gets none, so a later comparison can
// measure injection against memory off. route-handler.cjs applies these.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const sessionSeen = require('../utils/session-seen.cjs');

// Claude Code loads these into every session itself.
const INSTRUCTION_FILES = ['CLAUDE.md', 'CLAUDE.local.md'];

/** A hit whose source is one of the instruction files. */
function fromInstructionFile(hit) {
  const file = hit && hit.metadata && hit.metadata.filePath;
  return !!file && INSTRUCTION_FILES.indexOf(path.basename(String(file))) !== -1;
}

/**
 * 'off' when this session is held out: MONOMIND_SECOND_BRAIN=off, or the
 * session id hashes into the `holdout` share (0 to 1) of second-brain.json.
 * The assignment is stable for a session. Without a session id: 'on'.
 *
 * `"holdoutBy": "prompt"` holds out that share of prompts instead (opt-in): the
 * arm is a hash of the session id and the prompt, so a session sees both arms
 * and the same prompt gets the same arm within it. Without a session id the
 * prompt alone decides.
 */
function arm(conf, sessionId, prompt) {
  if (String(process.env.MONOMIND_SECOND_BRAIN || '').toLowerCase() === 'off') return 'off';
  const share = Number(conf && conf.holdout);
  if (!(share > 0)) return 'on';
  const byPrompt = conf.holdoutBy === 'prompt' && typeof prompt === 'string' && prompt !== '';
  if (!byPrompt && !sessionId) return 'on';
  const unit = byPrompt ? String(sessionId || '') + '\0' + prompt : String(sessionId);
  const point = crypto.createHash('sha256').update(unit).digest().readUInt32BE(0) / 0x100000000;
  return point < Math.min(share, 1) ? 'off' : 'on';
}

/**
 * The opt-in fused-score gate (#900): `true` for the calibrated floor, a number
 * (above 0, up to 1) for one of your own, undefined when off. The default is
 * off. MONOMIND_SECOND_BRAIN_FUSED_GATE (`1`, `on`, `true`, a number, or `0`,
 * `off`, `false`) wins over `"fusedGate"` in second-brain.json; any other value
 * of it is ignored.
 */
function fusedGate(conf) {
  const fromValue = function(v) {
    if (v === true) return true;
    return typeof v === 'number' && v > 0 && v <= 1 ? v : undefined;
  };
  const env = String(process.env.MONOMIND_SECOND_BRAIN_FUSED_GATE || '').trim().toLowerCase();
  if (env === '1' || env === 'on' || env === 'true') return true;
  if (env === '0' || env === 'off' || env === 'false') return undefined;
  if (env !== '' && Number.isFinite(Number(env))) return fromValue(Number(env));
  return fromValue(conf && conf.fusedGate);
}

/**
 * Opt-in restore of keyword-only Second Brain prompt injection (#900). Off by
 * default: keyword mode delivered 0/24 required notes and 12/12 conflicting
 * rules. Set MONOMIND_SECOND_BRAIN_KEYWORD_FALLBACK=1 (or `on` / `true`) to
 * restore keyword-mode and local-fallback injection.
 */
function keywordFallback() {
  const env = String(process.env.MONOMIND_SECOND_BRAIN_KEYWORD_FALLBACK || '').trim().toLowerCase();
  return env === '1' || env === 'on' || env === 'true';
}

/**
 * Once-per-session advisory when the document store could not run semantically.
 * Returns null when semantic search actually ran (e.g. no-semantic-matches or
 * empty store) so no setup/download message is printed.
 */
function semanticUnavailableNotice(data) {
  if (!data || data.method === 'semantic') return null;
  const reason = data.fallbackReason;
  if (reason === 'no-embedding-model' || (!reason && data.method === 'keyword')) {
    return {
      key: 'sb-no-embeddings',
      skipReason: 'no-embedding-model',
      message:
        '[SECOND BRAIN] semantic injection disabled: no embedding model — run `monomind download-embeddings` to enable it (or set MONOMIND_SECOND_BRAIN_KEYWORD_FALLBACK=1 for keyword fallback)',
    };
  }
  if (reason === 'other-model-vectors') {
    return {
      key: 'sb-other-model-vectors',
      skipReason: 'other-model-vectors',
      message:
        '[SECOND BRAIN] semantic injection disabled: entries were embedded with another model — run `monomind memory backfill` (or set MONOMIND_SECOND_BRAIN_KEYWORD_FALLBACK=1 for keyword fallback)',
    };
  }
  if (reason === 'embedding-failed') {
    return {
      key: 'sb-embedding-failed',
      skipReason: 'embedding-failed',
      message:
        '[SECOND BRAIN] semantic injection disabled: embedding generation failed (or set MONOMIND_SECOND_BRAIN_KEYWORD_FALLBACK=1 for keyword fallback)',
    };
  }
  return null;
}

/**
 * True when the server response ran in true keyword mode (semantic search could
 * not run), as opposed to a semantic-capable search whose vector path found no
 * matches above threshold (`keyword-fallback` with `no-semantic-matches`).
 */
function isKeywordOnlySearch(data) {
  return !!semanticUnavailableNotice(data) || !!(data && data.method === 'keyword');
}

/** True when `knowledgeDir` has at least one live ingested document in doc-metadata.jsonl. */
function hasIngestedDocuments(knowledgeDir) {
  if (!knowledgeDir) return false;
  try {
    const raw = fs.readFileSync(path.join(knowledgeDir, 'doc-metadata.jsonl'), 'utf-8');
    const latest = new Map();
    const lines = raw.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line) continue;
      try {
        const rec = JSON.parse(line);
        if (rec && typeof rec === 'object') {
          latest.set(String(rec.filePath || '') + '\0' + String(rec.scope || ''), rec);
        }
      } catch (_) { /* ignore torn line */ }
    }
    for (const rec of latest.values()) {
      if (rec.chunkCount === undefined || rec.chunkCount >= 0) return true;
    }
    return false;
  } catch (_) {
    return false;
  }
}

/**
 * Once-per-session setup notice when the project has ingested documents but no
 * verified dashboard answered (and keyword fallback is not opted in).
 * Returns null for transient or server errors (timeout, auth, http-*, not-loopback).
 */
function noDashboardNotice(skipReason) {
  if (
    skipReason !== 'unpaired' &&
    skipReason !== 'dead-pid' &&
    skipReason !== 'unreachable' &&
    skipReason !== 'unverified'
  ) {
    return null;
  }
  return {
    key: 'sb-no-dashboard',
    message:
      '[SECOND BRAIN] semantic injection disabled: no dashboard running — run `monomind ui` (or `monomind init --dashboard`) and `monomind download-embeddings` to enable it (or set MONOMIND_SECOND_BRAIN_KEYWORD_FALLBACK=1 for keyword fallback)',
  };
}

/** `hits` without those already injected in this session. */
function unseen(cwd, sessionId, hits) {
  const fresh = sessionSeen.unseen(cwd, 'second-brain', sessionId, hits.map(function(h) { return String(h.key); }));
  return hits.filter(function(h) { return fresh.indexOf(String(h.key)) !== -1; });
}

/** Note `hits` as injected in this session (in the holdout too: what it would have injected). */
function remember(cwd, sessionId, hits) {
  sessionSeen.remember(cwd, 'second-brain', sessionId, hits.map(function(h) { return String(h.key); }));
}

/** Tokens of printed text, as the gate reports them (characters / 4). */
function tokens(text) {
  return Math.ceil(String(text || '').length / 4);
}

module.exports = {
  INSTRUCTION_FILES: INSTRUCTION_FILES,
  fromInstructionFile: fromInstructionFile,
  arm: arm,
  fusedGate: fusedGate,
  keywordFallback: keywordFallback,
  semanticUnavailableNotice: semanticUnavailableNotice,
  isKeywordOnlySearch: isKeywordOnlySearch,
  hasIngestedDocuments: hasIngestedDocuments,
  noDashboardNotice: noDashboardNotice,
  unseen: unseen,
  remember: remember,
  tokens: tokens,
};
