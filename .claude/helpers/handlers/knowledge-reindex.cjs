'use strict';
// Split out of session-restore-handler.cjs: the session-start re-ingest of the
// project's documents (the Second Brain).

const path = require('path');
const fs = require('fs');

// #416: the background Second Brain reindex. Ingests only the curated corpus
// (docs/, doc/ and top-level *.md) with the INSTALLED CLI — never
// `npx -y monomind@latest`, which pulled a different version and swept the
// whole repo (package READMEs, duplicates, org run logs). Dot-dirs
// (.agents .gemini .kimi-code .opencode .codex .monomind .mail) never match
// these targets, and ingestDirectory skips them inside docs/ too; identical
// content collapses onto the same `doc:<contentHash>:<i>` chunk keys.
//
// Nobody asked for this run, so it leaves out what .monomindignore names, and
// what git ignores unless a user named it in `doc ingest` (utils/doc-ignore.cjs).
// The CLI is told so too, in the environment.
// Returns { cmd, args, env, targets, leftOut } or null when there is no local
// CLI or nothing in scope.
function knowledgeIngestCommand(root, pathEnv) {
  var found = [];
  ['docs', 'doc'].forEach(function(d) {
    try { if (fs.statSync(path.join(root, d)).isDirectory()) found.push(d); } catch (_) {}
  });
  try {
    fs.readdirSync(root).filter(function(n) {
      // GRAPH_REPORT.md is rewritten by every graph build (#896).
      return n.toLowerCase().endsWith('.md') && n !== 'GRAPH_REPORT.md' &&
        fs.statSync(path.join(root, n)).isFile();
    }).sort().forEach(function(n) { found.push(n); });
  } catch (_) {}
  var excluded = require('../utils/doc-ignore.cjs').leftOut(root, found);
  var targets = found.filter(function(t) { return !excluded.has(t); });
  if (targets.length === 0) return null;
  var leftOut = found.filter(function(t) { return excluded.has(t); }).map(function(t) {
    return { name: t, by: excluded.get(t) };
  });
  var ingestArgs = ['doc', 'ingest'].concat(targets);
  // Added to the environment of the run, never copied from it: this result is
  // printed by tests and logs.
  var env = { MONOMIND_DOC_INGEST_AUTOMATIC: '1' };
  var rest = { env: env, targets: targets, leftOut: leftOut };
  var bin = require('../utils/monograph-resolve.cjs').findMonomindBin(root, pathEnv);
  if (bin) return Object.assign({ cmd: bin, args: ingestArgs }, rest);
  var cli = path.join(root, 'packages', '@monomind', 'cli', 'bin', 'cli.js');
  if (fs.existsSync(cli)) return Object.assign({ cmd: process.execPath, args: [cli].concat(ingestArgs) }, rest);
  return null;
}

// #901: a dry-run `doc reconcile` — the indexed documents whose file is gone.
// Reads the log and stats the paths; changes nothing.
function missingDocuments(metadataFile) {
  var latest = new Map(); // last record per (path, scope) wins
  fs.readFileSync(metadataFile, 'utf-8').split('\n').forEach(function(line) {
    try {
      var m = JSON.parse(line);
      latest.set(m.filePath + '\0' + m.scope, m);
    } catch (_) { /* blank or torn line */ }
  });
  var indexed = Array.from(latest.values()).filter(function(m) { return m.chunkCount >= 0; });
  var missing = indexed.filter(function(m) {
    try { fs.statSync(m.filePath); return false; }
    catch (e) { return e.code === 'ENOENT' || e.code === 'ENOTDIR'; }
  });
  return { total: indexed.length, missing: missing.map(function(m) { return m.filePath; }) };
}

// The nearest enclosing knowledge base, CWD first. The CLI keys the store to the
// PROJECT ROOT, so a session started in a package subdirectory finds no
// doc-metadata.jsonl under CWD and would silently stop re-ingesting forever.
// Everything below (mtime gate, marker, document scan, spawn cwd) uses this one
// resolved root, so the check and the ingest can never disagree about which
// brain they mean.
//
// A stat walk, not `git rev-parse` (monograph.cjs's pattern): this runs on EVERY
// session start, including the majority with no knowledge base at all, and
// spawning git there costs a subprocess per session and writes "not a git
// repository" to stderr.
function knowledgeRoot(cwd) {
  var probe = cwd;
  for (var up = 0; up < 8; up++) {
    if (fs.existsSync(path.join(probe, '.monomind', 'knowledge', 'doc-metadata.jsonl'))) return probe;
    var parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  return null;
}

// Second Brain continuous ingestion — the generated CLAUDE.md promises
// "re-indexing happens automatically on session start"; make that true for
// user documents. Gated on (a) an active knowledge base, (b) at least one
// document newer than the last ingest, (c) a 30-min rate limit. Detached+unref
// spawn — session start never waits on model loading.
function reindexKnowledge(cwd, log) {
  var root = knowledgeRoot(cwd);
  if (!root) return;
  var metaPath = path.join(root, '.monomind', 'knowledge', 'doc-metadata.jsonl');
  var metaMtime = fs.statSync(metaPath).mtimeMs;
  var markerPath = path.join(root, '.monomind', 'knowledge', 'reindex-check.json');
  var lastCheck = 0;
  try { lastCheck = JSON.parse(fs.readFileSync(markerPath, 'utf-8')).ts || 0; } catch (_) {}
  if (Date.now() - lastCheck <= 30 * 60 * 1000) return;
  // Marker BEFORE the scan (not only when dirty): the 2000-stat walk itself is
  // what needs rate-limiting — on a clean tree it used to re-run on every single
  // session start. Fail-closed: skip when the marker can't be written, so an
  // unwritable disk can't cause per-session scans either.
  try {
    fs.writeFileSync(markerPath, JSON.stringify({ ts: Date.now() }), 'utf-8');
  } catch (_) { return; }
  var gone = missingDocuments(metaPath);
  if (gone.missing.length > 0) {
    log('[KNOWLEDGE_STALE] ' + gone.missing.length + ' of ' + gone.total +
      ' indexed documents are no longer on disk (' +
      gone.missing.slice(0, 3).map(function(f) { return path.relative(root, f); }).join(', ') +
      (gone.missing.length > 3 ? ', ...' : '') +
      ') — list: monomind doc reconcile · forget: monomind doc reconcile --apply');
  }
  // Cheap bounded scan: any document changed since the last ingest?
  var DOC_EXT = { '.md': 1, '.txt': 1, '.pdf': 1, '.docx': 1 };
  var dirty = false;
  var scanned = 0;
  var walk = function(dir, depth) {
    if (dirty || depth > 3 || scanned > 2000) return;
    var names;
    try { names = fs.readdirSync(dir); } catch (_) { return; }
    for (var ni = 0; ni < names.length && !dirty; ni++) {
      var n = names[ni];
      if (n.charAt(0) === '.' || n === 'node_modules' || n === 'dist') continue;
      var p = path.join(dir, n);
      var st;
      try { st = fs.statSync(p); } catch (_) { continue; }
      scanned++;
      if (st.isDirectory()) { walk(p, depth + 1); continue; }
      var ext = path.extname(n).toLowerCase();
      if (DOC_EXT[ext] && st.mtimeMs > metaMtime) dirty = true;
    }
  };
  var command = knowledgeIngestCommand(root);
  // Only the ingest scope counts as a change — an edited package README must not
  // trigger a reindex that won't touch it.
  if (command) {
    command.targets.forEach(function(t) {
      var tp = path.join(root, t);
      var tst;
      try { tst = fs.statSync(tp); } catch (_) { return; }
      if (tst.isDirectory()) walk(tp, 1);
      else if (tst.mtimeMs > metaMtime) dirty = true;
    });
  }
  if (!dirty) return;
  var child = require('child_process').spawn(command.cmd, command.args, {
    cwd: root,
    detached: true,
    stdio: 'ignore',
    env: Object.assign({}, process.env, command.env),
    shell: process.platform === 'win32',
    windowsHide: true,
  });
  // Without an error listener, a missing CLI binary emits an unhandled 'error'
  // event and crashes the whole session-start hook.
  child.on('error', function () { /* CLI unavailable — reindex on a later session */ });
  child.unref();
  log('[KNOWLEDGE_REINDEX] changed documents detected — re-ingesting in background');
  if (command.leftOut.length > 0) {
    log('[KNOWLEDGE_REINDEX] left out by ignore rules: ' +
      command.leftOut.slice(0, 8).map(function(l) { return l.name + ' (' + l.by + ')'; }).join(', ') +
      (command.leftOut.length > 8 ? ', ... ' + (command.leftOut.length - 8) + ' more' : '') +
      ' — index a gitignored one with: monomind doc ingest <path>');
  }
}

module.exports = { knowledgeIngestCommand: knowledgeIngestCommand, reindexKnowledge: reindexKnowledge };
