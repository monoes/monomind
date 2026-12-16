'use strict';
// Whether the files a monograph build read uncommitted still hold that content
// (`index_meta.build_worktree`). Reverting or stashing such an edit moves no
// commit, so comparing with HEAD alone calls the graph current. The comparison
// is that of @monoes/monograph's staleness/worktree-state.ts, repeated here
// with node:sqlite and plain fs calls so the SessionStart hook neither loads
// the package nor waits for it: that hook has 5 seconds.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { suppressSqliteWarning } = require('./monograph-resolve.cjs');

const MAX_HASHED_BYTES = 16 * 1024 * 1024;
// Reading stops here and the file counts as changed: a rebuild settles it.
const BUDGET_MS = 1500;

function readIndexMeta(dbPath) {
  try {
    return suppressSqliteWarning(function () {
      var DatabaseSync = require('node:sqlite').DatabaseSync;
      var db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        var rows = db.prepare('SELECT key, value FROM index_meta').all();
        return new Map(rows.map(function (r) { return [r.key, r.value]; }));
      } finally { db.close(); }
    });
  } catch (_) { return new Map(); }
}

function parsed(raw) {
  try { return JSON.parse(raw); } catch (_) { return null; }
}

function holds(file, recorded, deadline) {
  var stat;
  try { stat = fs.lstatSync(file); } catch (_) { return recorded === null; }
  // No hash: a nested repository, which no build can record either, or a file
  // that changed while the build ran.
  if (recorded && !recorded.hash) return stat.isDirectory();
  if (!recorded || recorded.size !== stat.size) return false;
  if (recorded.mtimeMs === stat.mtimeMs) return true;
  if (Date.now() > deadline) return false;
  try {
    var content = stat.isSymbolicLink() ? fs.readlinkSync(file)
      : stat.size > MAX_HASHED_BYTES ? stat.size + ':' + stat.mtimeMs
        : fs.readFileSync(file);
    return crypto.createHash('sha1').update(content).digest('hex') === recorded.hash;
  } catch (_) { return false; }
}

// Untracked paths the graph never reads (see monograph's scan-excludes.ts).
const UNREAD = /(^|\/)(\.monomind|\.claude|node_modules)\//;

/** A path git lists as uncommitted that the build did not record, or null. */
function unrecordedPath(projectDir, record) {
  try {
    var git = function (args) {
      return execFileSync('git', args, {
        cwd: projectDir, encoding: 'utf-8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'],
        env: Object.assign({}, process.env, { GIT_OPTIONAL_LOCKS: '0' }), // #681
      });
    };
    var strip = 3 + git(['rev-parse', '--show-prefix']).trim().length;
    return git(['status', '--porcelain', '-z', '--no-renames', '--untracked-files=all', '--', '.'])
      .split('\0')
      .filter(function (entry) { return entry.length > 3; })
      .map(function (entry) { return entry.slice(strip); })
      .find(function (rel) {
        return rel !== record.report && !UNREAD.test(rel) &&
          !Object.prototype.hasOwnProperty.call(record.paths, rel);
      }) || null;
  } catch (_) { return null; }
}

/** The first path of `projectDir` that no longer holds what was indexed, or null. */
function changedSinceIndexed(projectDir, raw) {
  var record = parsed(raw);
  if (!record || !record.paths) return null; // no record: a graph from before there was one
  var deadline = Date.now() + BUDGET_MS;
  var found = Object.keys(record.paths).find(function (rel) {
    return !holds(path.join(projectDir, rel), record.paths[rel], deadline);
  });
  return found === undefined ? unrecordedPath(projectDir, record) : found;
}

/** The version of the monograph package `entry` belongs to, or null. */
function packageVersion(entry) {
  for (var dir = path.dirname(entry); dir !== path.dirname(dir); dir = path.dirname(dir)) {
    try {
      var pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf-8'));
      if (pkg.name === '@monoes/monograph') return String(pkg.version);
    } catch (_) { /* no manifest at this level */ }
  }
  return null;
}

/**
 * Why a graph at HEAD may still not be current, or null. The build itself makes
 * the full check; this only says whether to start it (#881). `entry` is the
 * monograph module that would build.
 */
function whyNotFresh(projectDir, dbPath, entry) {
  var meta = readIndexMeta(dbPath);
  if (meta.has('build_in_progress')) return 'the last build did not finish';
  var built = ((parsed(meta.get('manifest')) || {}).extractor || '').split('+')[0];
  var installed = entry && packageVersion(entry);
  // Only an upgrade: an older copy (an npx cache) must not rebuild over a newer graph.
  if (built && installed && installed.localeCompare(built, 'en', { numeric: true }) > 0) {
    return 'monograph ' + installed + ' replaced ' + built;
  }
  if ((parsed(meta.get('build_inputs')) || {}).hidden) return 'it reads files git cannot check';
  var changed = changedSinceIndexed(projectDir, meta.get('build_worktree'));
  return changed === null ? null : changed + ' changed since it was indexed';
}

module.exports = { whyNotFresh };
