'use strict';

/**
 * Which installed helpers the session-start refresh may replace (#911). Same
 * rule as the CLI's src/init/file-guard.ts: a helper is monomind's when
 * .monomind/init-manifest.json records its content, or when some release
 * shipped it (shipped-hashes.json beside the bundled helpers). Anything else
 * the user wrote or edited: it is kept, and the new version is written beside
 * it as <file>.monomind-new.
 *
 * An older bundle than the release that wrote the project's helpers
 * (.monomind/helpers-version.json, as src/init/helper-version.ts) replaces
 * nothing.
 */

const { claudeDir, monomindDir } = require('./setup-dir.cjs');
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

/** Numeric x.y.z order; a prerelease sorts before its release. */
function compareReleases(a, b) {
  const parse = (v) => {
    const dash = v.indexOf('-');
    const core = dash === -1 ? v : v.slice(0, dash);
    return { n: core.split('.').map(Number), pre: dash === -1 ? '' : v.slice(dash + 1) };
  };
  const x = parse(a);
  const y = parse(b);
  for (let i = 0; i < 3; i++) {
    const d = (x.n[i] || 0) - (y.n[i] || 0);
    if (d !== 0) return d;
  }
  if (x.pre === y.pre) return 0;
  if (!x.pre || !y.pre) return x.pre ? -1 : 1;
  return x.pre < y.pre ? -1 : 1;
}

function versionIn(file) {
  const version = (readJson(file) || {}).version;
  return typeof version === 'string' && /^\d+\.\d+\.\d+/.test(version) ? version : null;
}

/**
 * Refresh `names` (paths under the helper tree, '/'-separated) in the project
 * from `bundledDir`. Returns the names written, and those newly kept with a
 * `.monomind-new` beside them. `newer` is set, and nothing written, when a
 * newer release than the bundle wrote the project's helpers.
 */
function syncHelpers(projectDir, bundledDir, names) {
  const manifestFile = path.join(monomindDir(projectDir), 'init-manifest.json');
  const manifest = readJson(manifestFile); // null: leave it alone
  const files = Object.assign({}, manifest && manifest.files);
  const shipped = readJson(path.join(bundledDir, 'shipped-hashes.json')) || {};
  const result = { written: [], kept: [] };
  const stampFile = path.join(monomindDir(projectDir), 'helpers-version.json');
  // <package>/.claude/helpers: the bundle's own package.json names its release.
  const bundled = versionIn(path.join(bundledDir, '..', '..', 'package.json'));
  const recorded = versionIn(stampFile);
  if (bundled && recorded && compareReleases(recorded, bundled) > 0) {
    result.newer = { project: recorded, bundled };
    return result;
  }

  for (const name of names) {
    try {
      const source = path.join(bundledDir, name);
      if (!fs.existsSync(source)) continue;
      const next = fs.readFileSync(source);
      const local = path.join(claudeDir(projectDir), 'helpers', name);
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
  if (bundled && bundled !== recorded && fs.existsSync(path.dirname(stampFile))) {
    try { writeAtomic(stampFile, JSON.stringify({ version: bundled }) + '\n'); }
    catch (_) { /* refreshed as before next time */ }
  }
  return result;
}

module.exports = { syncHelpers };
