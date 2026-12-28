'use strict';
// Split out of session-restore-handler.cjs: the session-start re-ingest of the
// project's documents (the Second Brain).

const { monomindDir } = require('../utils/setup-dir.cjs');
const path = require('path');
const fs = require('fs');

// The extensions an ingest takes (DOC_EXTENSIONS in the CLI's
// capabilities/cap-documents.ts; a test holds the two equal).
const DOC_EXTENSIONS = [
  '.md', '.txt', '.rst', '.tex', '.csv', '.tsv', '.docx', '.doc', '.xlsx', '.xls', '.pptx', '.ppt',
  '.odt', '.ods', '.odp', '.html', '.htm', '.xhtml', '.mhtml', '.mht', '.pdf', '.rtf', '.epub',
  '.pages',
];
// Directories an ingest never enters (knowledge/document-walk.ts).
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', '.monomind', '.claude', '.next',
  '__pycache__', '.venv', 'vendor']);
// What decides what an ingest leaves out, in the places a run covers.
const IGNORE_FILES = ['.git/info/exclude'].concat(...['', 'docs/', 'doc/'].map(function(dir) {
  return [dir + '.gitignore', dir + '.monomindignore'];
}));
// The walk for changed files stops here: session start must not wait on it.
const SCAN_FILES = 2000;
const SCAN_MS = 1000;

// GRAPH_REPORT.md is rewritten by every graph build (#896).
const isDocument = (name) =>
  DOC_EXTENSIONS.includes(path.extname(name).toLowerCase()) && name !== 'GRAPH_REPORT.md';

/** The live records of a metadata log: the last per (path, scope), removals dropped. */
function liveDocuments(metadataFile) {
  var latest = new Map();
  fs.readFileSync(metadataFile, 'utf-8').split('\n').forEach(function(line) {
    try {
      var m = JSON.parse(line);
      latest.set(m.filePath + '\0' + m.scope, m);
    } catch (_) { /* blank or torn line */ }
  });
  return Array.from(latest.values()).filter(function(m) { return m.chunkCount >= 0; });
}

const metadataFile = (root) => path.join(monomindDir(root), 'knowledge', 'doc-metadata.jsonl');

// Whether `rel` under `root`, links resolved, is still inside the project: a
// link there can name any file on the machine, and the run would index it.
function insideRoot(root, rel) {
  try {
    var r = path.relative(fs.realpathSync(root), fs.realpathSync(path.join(root, rel)));
    return r === '' || (r !== '..' && !r.startsWith('..' + path.sep) && !path.isAbsolute(r));
  } catch (_) { return false; }
}

// #416: the background Second Brain reindex. Ingests only the curated corpus
// (docs/, doc/ and top-level *.md) with the INSTALLED CLI — never
// `npx -y monomind@latest`, which pulled a different version and swept the
// whole repo (package READMEs, duplicates, org run logs). Dot-dirs
// (.agents .gemini .kimi-code .opencode .codex .monomind .mail) never match
// these targets, and ingestDirectory skips them inside docs/ too; identical
// content collapses onto the same `doc:<contentHash>:<i>` chunk keys.
//
// A top-level file of another type that is already indexed is refreshed too.
//
// Nobody asked for this run, so it leaves out what .monomindignore names, and
// what git ignores unless a user named it in `doc ingest` (utils/doc-ignore.cjs).
// The CLI is told so too, in the environment.
// Returns { cmd, args, env, targets, leftOut } or null when there is no local
// CLI or nothing in scope.
function knowledgeIngestCommand(root, pathEnv) {
  var found = [];
  ['docs', 'doc'].forEach(function(d) {
    try {
      // lstat: a docs/ that is a link is not swept, as the CLI does not follow
      // links to folders in a run nobody asked for.
      if (fs.lstatSync(path.join(root, d)).isDirectory()) found.push(d);
    } catch (_) {}
  });
  var indexed = new Set();
  try {
    liveDocuments(metadataFile(root)).forEach(function(m) {
      if (m.scope === 'shared' && path.dirname(m.filePath) === root) {
        indexed.add(path.basename(m.filePath));
      }
    });
  } catch (_) { /* no log yet */ }
  try {
    fs.readdirSync(root).filter(function(n) {
      return isDocument(n) && (n.toLowerCase().endsWith('.md') || indexed.has(n)) &&
        fs.statSync(path.join(root, n)).isFile() && insideRoot(root, n);
    }).sort().forEach(function(n) { found.push(n); });
  } catch (_) {}
  var ignore = require('../utils/doc-ignore.cjs');
  // What a user named below docs/ or doc/ is still taken when the directory as a
  // whole is left out.
  Array.from(ignore.namedPaths(root)).sort().forEach(function(named) {
    var rel = path.relative(root, named).split(path.sep).join('/');
    if (/^docs?\//.test(rel) && fs.existsSync(named) && insideRoot(root, rel)) found.push(rel);
  });
  var excluded = ignore.leftOut(root, found);
  var targets = found.filter(function(t) {
    var parts = t.split('/');
    // Below a directory that is taken, the directory covers it.
    return !excluded.has(t) &&
      (parts.length === 1 || found.indexOf(parts[0]) === -1 || excluded.has(parts[0]));
  });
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

const isGone = (error) => error.code === 'ENOENT' || error.code === 'ENOTDIR';

// #901: a dry-run `doc reconcile` — the indexed documents whose file is gone.
// Reads the log and stats the paths; changes nothing.
function missingDocuments(indexed) {
  var missing = indexed.filter(function(m) {
    try { fs.statSync(m.filePath); return false; }
    catch (e) { return isGone(e); }
  });
  return {
    total: indexed.length,
    missing: missing.map(function(m) { return m.filePath; }),
    missingRecords: missing,
  };
}

const STRAY_DIR_ENTRIES = new Set(['icon', 'icon\r', 'desktop.ini', 'thumbs.db']);

function isStrayDirEntry(name) {
  return name.charAt(0) === '.' || STRAY_DIR_ENTRIES.has(name.toLowerCase());
}

function isEmptyDirectory(dir) {
  try {
    return !fs.readdirSync(dir).some(function(name) { return !isStrayDirEntry(name); });
  } catch (_) { return false; }
}

function isSafeMissingOutsideDocs(root, filePath) {
  var rootDev;
  try { rootDev = fs.statSync(root).dev; } catch (_) { return false; }
  var relDir = path.relative(root, path.dirname(filePath));
  if (relDir.startsWith('..') || path.isAbsolute(relDir)) return false;
  var segments = relDir === '' ? [] : relDir.split(path.sep);
  var nearest = root;
  var cur = root;
  for (var i = 0; i < segments.length; i++) {
    cur = path.join(cur, segments[i]);
    var lstat;
    try { lstat = fs.lstatSync(cur); }
    catch (e) {
      if (isGone(e)) break;
      return false;
    }
    if (lstat.isSymbolicLink()) {
      var target;
      try { target = fs.statSync(cur); } catch (_) { return false; }
      if (!target.isDirectory() || target.dev !== rootDev) return false;
    } else if (lstat.isDirectory()) {
      if (lstat.dev !== rootDev) return false;
    } else {
      break;
    }
    nearest = cur;
  }
  try {
    if (fs.statSync(nearest).dev !== rootDev) return false;
    return fs.readdirSync(nearest).some(function(name) { return !isStrayDirEntry(name); });
  } catch (_) { return false; }
}

/** Clear restored files from `.monomind/knowledge/missing-paths.json`. */
function clearRestoredMissing(root) {
  var file = path.join(monomindDir(root), 'knowledge', 'missing-paths.json');
  var map;
  try { map = JSON.parse(fs.readFileSync(file, 'utf-8')); } catch (_) { return; }
  if (!map || typeof map !== 'object' || Array.isArray(map)) return;
  var changed = false;
  Object.keys(map).forEach(function(p) {
    try {
      fs.lstatSync(p);
      delete map[p];
      changed = true;
    } catch (_) { /* still gone */ }
  });
  if (!changed) return;
  try {
    if (Object.keys(map).length === 0) fs.unlinkSync(file);
    else fs.writeFileSync(file, JSON.stringify(map, null, 2) + '\n', 'utf-8');
  } catch (_) {}
}

/** Whether any missing shared document outside top-level/docs/doc is missing
 *  under a safe, non-empty parent and was not hand-named by the user. */
function hasOtherMissing(root, missingRecords) {
  if (!missingRecords || missingRecords.length === 0) return false;
  var candidates = missingRecords.filter(function(m) {
    if (m.scope !== 'shared' || m.canonicalUrl || m.provenance) return false;
    var rel = path.relative(root, m.filePath).split(path.sep).join('/');
    var parts = rel.split('/');
    return parts[0] !== '..' && parts.length > 1 && parts[0] !== 'docs' && parts[0] !== 'doc';
  });
  if (candidates.length === 0) return false;
  var ignore = require('../utils/doc-ignore.cjs');
  var named = Array.from(ignore.namedPaths(root))
    .map(function(p) { return path.resolve(p); })
    .filter(function(r) { return r !== root; });
  var isHandNamed = function(filePath) {
    return named.some(function(r) {
      return filePath === r || filePath.startsWith(r + path.sep);
    });
  };
  return candidates.some(function(m) {
    if (isHandNamed(m.filePath)) return false;
    try { fs.lstatSync(m.filePath); return false; }
    catch (e) { return isGone(e) && isSafeMissingOutsideDocs(root, m.filePath); }
  });
}

/**
 * Whether an indexed document the run covers (a top-level file, or one under
 * docs/ or doc/) is gone, changed, or now left out by an ignore rule.
 */
function indexedChanged(root, indexed, command, since) {
  var covers = function(names, rel) {
    return names.some(function(n) { return rel === n || rel.startsWith(n + '/'); });
  };
  var leftOut = command.leftOut.map(function(l) { return l.name; });
  return indexed.some(function(m) {
    if (m.scope !== 'shared') return false;
    var rel = path.relative(root, m.filePath).split(path.sep).join('/');
    var parts = rel.split('/');
    if (parts[0] === '..' || (parts.length > 1 && parts[0] !== 'docs' && parts[0] !== 'doc')) {
      return false;
    }
    var stat;
    try { stat = fs.statSync(m.filePath); }
    catch (e) {
      // An empty directory also looks like an unmounted volume: the run keeps
      // what was in it, so it is no reason to start one.
      return isGone(e) && !(parts.length > 1 && isEmptyDirectory(path.join(root, parts[0])));
    }
    if (!covers(command.targets, rel)) return covers(leftOut, rel);
    return stat.mtimeMs > since || (typeof m.size === 'number' && stat.size !== m.size);
  });
}

/** Whether a document under the targets was written since `since`. */
function targetsChanged(root, targets, since) {
  var scanned = 0;
  var deadline = Date.now() + SCAN_MS;
  var newer = function(file) {
    try { return fs.statSync(file).mtimeMs > since; } catch (_) { return false; }
  };
  var walk = function(dir, depth) {
    if (depth > 10) return false;
    var entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return false; }
    return entries.some(function(entry) {
      var n = entry.name;
      // As the ingest walk: no dot names, apart from .monodesign.
      if (n.charAt(0) === '.' && n !== '.monodesign') return false;
      if (++scanned > SCAN_FILES || Date.now() > deadline) return false;
      var full = path.join(dir, n);
      if (entry.isDirectory()) return !SKIP_DIRS.has(n) && walk(full, depth + 1);
      return entry.isFile() && isDocument(n) && newer(full);
    });
  };
  return targets.some(function(t) {
    var full = path.join(root, t);
    try {
      return fs.statSync(full).isDirectory() ? walk(full, 0) : newer(full);
    } catch (_) { return false; }
  });
}

/** The ignore files as they are now: a signature, and the newest change. */
function ignoreState(root) {
  var newest = 0;
  var signature = IGNORE_FILES.map(function(name) {
    try {
      var stat = fs.statSync(path.join(root, name));
      newest = Math.max(newest, stat.mtimeMs);
      return name + ':' + stat.mtimeMs + ':' + stat.size;
    } catch (_) { return ''; }
  }).filter(Boolean).join(';');
  return { signature: signature, newest: newest };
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
    if (fs.existsSync(path.join(monomindDir(probe), 'knowledge', 'doc-metadata.jsonl'))) return probe;
    var parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  return null;
}

// Second Brain continuous ingestion — the generated CLAUDE.md promises
// "re-indexing happens automatically on session start"; make that true for
// user documents. Gated on (a) an active knowledge base, (b) a document or
// ignore rule that changed since the last ingest, renames and removals
// included, (c) a 30-min rate limit. Detached+unref spawn — session start never
// waits on model loading.
function reindexKnowledge(cwd, log) {
  var root = knowledgeRoot(cwd);
  if (!root) return;
  var metaPath = path.join(monomindDir(root), 'knowledge', 'doc-metadata.jsonl');
  var metaMtime = fs.statSync(metaPath).mtimeMs;
  var markerPath = path.join(monomindDir(root), 'knowledge', 'reindex-check.json');
  var marker = {};
  try { marker = JSON.parse(fs.readFileSync(markerPath, 'utf-8')) || {}; } catch (_) {}
  var now = Date.now();
  if (now - (marker.ts || 0) <= 30 * 60 * 1000) return;
  var rules = ignoreState(root);
  // Compared with the rules last seen, so a change that moves no document starts
  // one run, not one every time.
  var rulesChanged = typeof marker.ignore === 'string'
    ? marker.ignore !== rules.signature
    : rules.newest > metaMtime;
  // Marker BEFORE the scan (not only when dirty): the 2000-stat walk itself is
  // what needs rate-limiting — on a clean tree it used to re-run on every single
  // session start. Fail-closed: skip when the marker can't be written, so an
  // unwritable disk can't cause per-session scans either.
  var seen = { ts: now, ignore: rules.signature };
  if (typeof marker.missingSweepTs === 'number') seen.missingSweepTs = marker.missingSweepTs;
  try {
    fs.writeFileSync(markerPath, JSON.stringify(seen), 'utf-8');
  } catch (_) { return; }
  clearRestoredMissing(root);
  var indexed = liveDocuments(metaPath);
  var gone = missingDocuments(indexed);
  if (gone.missing.length > 0) {
    log('[KNOWLEDGE_STALE] ' + gone.missing.length + ' of ' + gone.total +
      ' indexed documents are no longer on disk (' +
      gone.missing.slice(0, 3).map(function(f) { return path.relative(root, f); }).join(', ') +
      (gone.missing.length > 3 ? ', ...' : '') +
      ') — list: monomind doc reconcile · forget: monomind doc reconcile --apply');
  }
  var command = knowledgeIngestCommand(root);
  if (!command) return;
  var otherMissing = hasOtherMissing(root, gone.missingRecords);
  var otherMissingDue = otherMissing && (now - (marker.missingSweepTs || 0) >= 24 * 60 * 60 * 1000);
  // Only what the run covers counts as a change — an edited package README must
  // not trigger a reindex that won't touch it.
  var dirty = rulesChanged || indexedChanged(root, indexed, command, metaMtime) ||
    targetsChanged(root, command.targets, metaMtime) || otherMissingDue;
  if (!dirty) return;
  if (otherMissing) {
    seen.missingSweepTs = now;
    try { fs.writeFileSync(markerPath, JSON.stringify(seen), 'utf-8'); } catch (_) {}
  }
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

module.exports = {
  DOC_EXTENSIONS: DOC_EXTENSIONS,
  knowledgeIngestCommand: knowledgeIngestCommand,
  reindexKnowledge: reindexKnowledge,
};
