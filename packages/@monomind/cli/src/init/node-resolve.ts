/**
 * How hook commands find `node` when the host that runs them has none on PATH
 * (an app started from the desktop, a version manager only the shell profile
 * loads): init records the node running it in the operator's
 * `~/.monomind/node-path`, and the commands try PATH first, then that file,
 * then the usual install places (node-lookup.ts).
 *
 * The record is never kept in the project: whoever edits the project could
 * point it at a program that lets everything through.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { atomicWriteFile } from './fs-helpers.js';

export { NO_NODE_BLOCKS, NO_NODE_QUIET, RESOLVE_NODE_ASSIGN } from './node-lookup.js';

const slashes = (p: string): string => p.replace(/\\/g, '/');

/**
 * Write the running node to `~/.monomind/node-path`: its real path, then a
 * PATH entry that leads to it (a package manager keeps that one across
 * upgrades). A node from the project (or any `node_modules`) is not recorded.
 * False when nothing could be written.
 */
export function recordNodePath(
  projectDir: string,
  home: string = os.homedir(),
  execPath: string = process.execPath,
): boolean {
  try {
    const name = path.basename(execPath);
    if (!/^node(\.exe)?$/i.test(name)) return false;
    const realOf = (p: string) => {
      try {
        return fs.realpathSync(p);
      } catch {
        return path.resolve(p);
      }
    };
    // The home directory as the project: a version manager's node is inside it.
    const projects =
      realOf(projectDir) === realOf(home)
        ? []
        : [path.resolve(projectDir), realOf(projectDir)].map((p) => p + path.sep);
    // Neither the path nor where it leads may be inside the project.
    const outside = (p: string) =>
      path.isAbsolute(p) &&
      [p, realOf(p)].every(
        (q) =>
          !q.split(path.sep).includes('node_modules') && !projects.some((r) => q.startsWith(r)),
      );
    const real = fs.realpathSync(execPath);
    const alias = (process.env.PATH ?? '')
      .split(path.delimiter)
      .map((dir) => path.join(dir, name))
      .find((p) => {
        if (p === execPath || !outside(p)) return false;
        try {
          return fs.realpathSync(p) === real;
        } catch {
          return false;
        }
      });
    const lines = [execPath, alias].filter((p): p is string => !!p && outside(p));
    if (lines.length === 0) return false;
    const dir = path.join(home, '.monomind');
    fs.mkdirSync(dir, { recursive: true });
    atomicWriteFile(path.join(dir, 'node-path'), `${lines.map(slashes).join('\n')}\n`);
    return true;
  } catch {
    return false;
  }
}

export const NODE_PATH_WARNING =
  'Could not record the node path in ~/.monomind/node-path: if the app running your agent has ' +
  'no node on PATH, the safety checks will block until that file holds one.';
