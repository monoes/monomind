'use strict';

/**
 * Which installed helpers the session-start refresh may replace (#911). Same
 * rule as the CLI's src/init/file-guard.ts: a helper is monomind's when
 * .monomind/init-manifest.json records its content, or when some release
 * shipped it (shipped-hashes.json beside the bundled helpers). Anything else
 * the user wrote or edited: it is kept, and the new version is written beside
 * it as <file>.monomind-new.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');
// Same form as contentHash() in the CLI's src/init/retired-files.ts.
const shippedHash = (data) => sha256(data.toString('utf-8').replace(/\r\n/g, '\n')).slice(0, 16);

/** Parsed JSON, {} when the file is absent, null when it cannot be read. */
function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf-8')) || null; }
  catch (e) { return e.code === 'ENOENT' ? {} : null; }
}

// Copy-via-rename, so a partial write can never leave a broken hook.
function writeAtomic(file, data, mode) {
  const tmp = file + '.' + process.pid + '.tmp';
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(tmp, data);
  if (mode) { try { fs.chmodSync(tmp, mode); } catch (_) {} }
  fs.renameSync(tmp, file);
}

function holds(file, data) {
  try { return fs.readFileSync(file).equals(data); } catch (_) { return false; }
}

/**
 * Refresh `names` (paths under the helper tree, '/'-separated) in the project
 * from `bundledDir`. Returns the names written, and those newly kept with a
 * `.monomind-new` beside them.
 */
function syncHelpers(projectDir, bundledDir, names) {
  const manifestFile = path.join(projectDir, '.monomind', 'init-manifest.json');
  const manifest = readJson(manifestFile); // null: leave it alone
  const files = Object.assign({}, manifest && manifest.files);
  const shipped = readJson(path.join(bundledDir, 'shipped-hashes.json')) || {};
  const result = { written: [], kept: [] };

  for (const name of names) {
    try {
      const source = path.join(bundledDir, name);
      if (!fs.existsSync(source)) continue;
      const next = fs.readFileSync(source);
      const local = path.join(projectDir, '.claude', 'helpers', name);
      const key = '.claude/helpers/' + name;
      const beside = local + '.monomind-new';
      if (fs.existsSync(local)) {
        const disk = fs.readFileSync(local);
        if (disk.equals(next)) continue;
        const ours = files[key] === sha256(disk) ||
          String(shipped[name] || '').split(' ').includes(shippedHash(disk));
        if (!ours) {
          if (!holds(beside, next)) {
            writeAtomic(beside, next);
            result.kept.push(name);
          }
          continue;
        }
      }
      writeAtomic(local, next, 0o755);
      fs.rmSync(beside, { force: true });
      files[key] = sha256(next);
      result.written.push(name);
    } catch (_) { /* one unreadable helper must not stop the rest */ }
  }

  // Record what was written, so the next release can refresh it again.
  if (manifest && result.written.length > 0) {
    try {
      const updated = Object.assign({ version: 1 }, manifest, { files: files });
      writeAtomic(manifestFile, JSON.stringify(updated, null, 2) + '\n');
    } catch (_) { /* without the record the shipped list still recognises it */ }
  }
  return result;
}

module.exports = { syncHelpers };
