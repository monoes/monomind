'use strict';
/**
 * Keep the operator's `~/.monomind/node-path` usable: hook commands run the
 * node it names when their host has none on PATH, so after an upgrade removes
 * that node the record is rewritten with the one running this session. Only a
 * record that already exists is touched; `init` creates it. The rules are the
 * ones of `recordNodePath` in the CLI (init/node-resolve.ts), plus one: this
 * happens unasked, so it records only a node that this user, and so an org
 * role, cannot create or replace. A node under the home directory, or a
 * Homebrew one, is left to `init` or the operator.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

function real(p) {
  try { return fs.realpathSync(p); } catch { return path.resolve(p); }
}

/** The lines to record for `execPath`: itself, then a PATH entry leading to it. */
function recordLines(projectDir, home, execPath, pathEnv) {
  const name = path.basename(execPath);
  if (!/^node(\.exe)?$/i.test(name)) return [];
  const projects = real(projectDir) === real(home)
    ? []
    : [path.resolve(projectDir), real(projectDir)].map((p) => p + path.sep);
  const outside = (p) => path.isAbsolute(p) && [p, real(p)].every((q) =>
    !q.split(path.sep).includes('node_modules') && !projects.some((r) => q.startsWith(r)));
  const target = real(execPath);
  const alias = (pathEnv || '').split(path.delimiter)
    .map((dir) => path.join(dir, name))
    .find((p) => p !== execPath && outside(p) && fs.existsSync(p) && real(p) === target);
  return [execPath, alias].filter((p) => p && outside(p));
}

/** Could this user, and so a role running as them, put something else at `p`? */
function replaceable(p) {
  try {
    // The owner of a read-only file or directory can make it writable.
    if (process.getuid && fs.lstatSync(p).uid === process.getuid()) return true;
    fs.accessSync(p, fs.constants.W_OK);
    return true;
  } catch (e) {
    return !['EACCES', 'EPERM', 'EROFS'].includes(e.code);
  }
}

/** True when nothing at, above or on the way to `p` passes `canReplace`. */
function fixed(p, canReplace) {
  const paths = [p, real(p)];
  try {
    for (let q = p; fs.lstatSync(q).isSymbolicLink() && paths.length < 40;) {
      q = path.resolve(path.dirname(q), fs.readlinkSync(q));
      paths.push(q);
    }
  } catch {
    return false;
  }
  return paths.every((q) => {
    for (let a = q; ; a = path.dirname(a)) {
      if (canReplace(a)) return false;
      if (path.dirname(a) === a) return true;
    }
  });
}

function refreshNodeRecord(projectDir, options) {
  const o = options || {};
  const env = o.env || process.env;
  if (env.MONOMIND_ORG_ROLE) return; // a role never writes the operator's files
  const home = o.home || os.homedir();
  const execPath = o.execPath || process.execPath;
  const file = path.join(home, '.monomind', 'node-path');
  try {
    if (fs.statSync(file).size > 4096) return;
    const target = real(execPath);
    const listed = fs.readFileSync(file, 'utf-8').split(/\r?\n/)
      .some((line) => line && path.isAbsolute(line) && real(line) === target);
    if (listed) return;
    const lines = recordLines(projectDir, home, execPath, env.PATH)
      .filter((p) => fixed(p, o.replaceable || replaceable));
    if (!lines.length) return;
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${lines.map((p) => p.replace(/\\/g, '/')).join('\n')}\n`, { flag: 'wx' });
    fs.renameSync(tmp, file);
  } catch {
    // no record, or not writable: the hooks fall back to /usr/bin/node
  }
}

module.exports = { refreshNodeRecord };
