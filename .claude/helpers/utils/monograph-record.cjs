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
const { suppressSqliteWarning } = require('./monograph-resolve.cjs');

const MAX_HASHED_BYTES = 16 * 1024 * 1024;
// Reading stops here and the file counts as changed: a rebuild settles it.
const BUDGET_MS = 1500;

function readRecordedPaths(dbPath) {
  try {
    return suppressSqliteWarning(function () {
      var DatabaseSync = require('node:sqlite').DatabaseSync;
      var db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        var row = db.prepare("SELECT value FROM index_meta WHERE key = 'build_worktree'").get();
        return JSON.parse(row.value).paths || {};
      } finally { db.close(); }
    });
  } catch (_) { return {}; } // no record: a graph from before there was one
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

/** The first path of `projectDir` that no longer holds what was indexed, or null. */
function changedSinceIndexed(projectDir, dbPath) {
  var recorded = readRecordedPaths(dbPath);
  var deadline = Date.now() + BUDGET_MS;
  var found = Object.keys(recorded).find(function (rel) {
    return !holds(path.join(projectDir, rel), recorded[rel], deadline);
  });
  return found === undefined ? null : found;
}

module.exports = { changedSinceIndexed };
