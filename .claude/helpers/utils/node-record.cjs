'use strict';
/**
 * Keep the operator's `~/.monomind/node-path` usable: hook commands run the
 * node it names when their host has none on PATH, so after an upgrade removes
 * that node the record is rewritten with the one running this session. Only a
 * record that already exists is touched; `init` creates it. The rules are the
 * ones of `recordNodePath` in the CLI (init/node-resolve.ts).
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
    const lines = recordLines(projectDir, home, execPath, env.PATH);
    if (!lines.length) return;
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${lines.map((p) => p.replace(/\\/g, '/')).join('\n')}\n`, { flag: 'wx' });
    fs.renameSync(tmp, file);
  } catch {
    // no record, or not writable: the hooks fall back to the usual places
  }
}

module.exports = { refreshNodeRecord };
