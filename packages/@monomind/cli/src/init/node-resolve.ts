/**
 * How hook commands find `node` when the host that runs them has none on PATH
 * (an app started from the desktop, a version manager only the shell profile
 * loads): init records the node running it in the operator's
 * `~/.monomind/node-path`, and the commands try PATH first, then that file.
 *
 * The record is never kept in the project: whoever edits the project could
 * point it at a program that lets everything through.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { atomicWriteFile } from './fs-helpers.js';

/**
 * POSIX shell snippet setting $n to `node`, else to the first absolute,
 * runnable path in the record, else to nothing. Runs inside `sh -c '…'`, so
 * it holds no single quote; no `$( )`, which old bash misparses around `case`.
 */
export const RESOLVE_NODE_ASSIGN =
  'n=node; command -v node >/dev/null 2>&1 || { n=; f="$HOME/.monomind/node-path"; ' +
  '[ -f "$f" ] && [ -r "$f" ] && while IFS= read -r c || [ -n "$c" ]; do case "$c" in ' +
  '/*|[A-Za-z]:*) [ -f "$c" ] && [ -x "$c" ] && n="$c" && break;; esac; done <"$f"; };';

/** When there is no node, a gate hook blocks and says how to fix it. */
export const NO_NODE_BLOCKS =
  '[ -n "$n" ] || { echo "[gates] BLOCKED: the safety check cannot run. There is no node on ' +
  'PATH and no working one recorded in ~/.monomind/node-path. Fix it in a terminal where node ' +
  'works: mkdir -p ~/.monomind && node -p process.execPath > ~/.monomind/node-path (or start ' +
  'this app from a shell that has node on PATH)." >&2; exit 2; };';

/** When there is no node, every other hook does nothing. */
export const NO_NODE_QUIET = '[ -n "$n" ] || exit 0;';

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
    // The home directory as the project: a version manager's node is inside it.
    const project =
      path.resolve(projectDir) === path.resolve(home) ? '' : path.resolve(projectDir) + path.sep;
    const outside = (p: string) =>
      path.isAbsolute(p) &&
      !p.split(path.sep).includes('node_modules') &&
      !(project && p.startsWith(project));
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
