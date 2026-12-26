/**
 * The shell a hook command uses to find `node` (see node-resolve.ts). No
 * imports: scripts/build-claude-plugin.mjs loads this file as it is.
 */

/**
 * POSIX shell snippet setting $n to `node`, else to a node found elsewhere,
 * else to nothing. With node on PATH it is one builtin. Otherwise it tries the
 * operator's record, then /usr/bin/node. A candidate is an absolute path
 * (`C:/…` only on Windows: elsewhere that is relative to the project) to a
 * program named node that answers `-v` with a version the helpers run on.
 * Runs inside `sh -c '…'`, so it holds no single quote; no `case` inside
 * `$( )`, which old bash misparses.
 *
 * Name no other place unless no org role can create or replace it: a role
 * runs as the operator, so that rules out version managers and Homebrew. On
 * Windows /usr/bin is inside the Git install, which may be the user's own.
 */
export const RESOLVE_NODE_ASSIGN = [
  'n=node; command -v node >/dev/null 2>&1 || { n=;',
  't(){ [ -z "$n" ] && [ -f "$1" ] && [ -x "$1" ] || return 0;',
  'case "$("$1" -v </dev/null 2>/dev/null)" in v1[89].*|v[2-9][0-9].*) n="$1";; esac; };',
  'f="$HOME/.monomind/node-path";',
  '[ -f "$f" ] && [ -r "$f" ] && while IFS= read -r c || [ -n "$c" ]; do c="${c%[[:cntrl:]]}";',
  'case "$c" in */node|*/node.exe|*\\\\node.exe) case "$c" in /*) t "$c";;',
  '[A-Za-z]:/*|[A-Za-z]:\\\\*) case "$(uname 2>/dev/null)" in MINGW*|MSYS*|CYGWIN*) t "$c";; esac;; esac;; esac;',
  'done <"$f";',
  'case "$(uname 2>/dev/null)" in MINGW*|MSYS*|CYGWIN*) ;; *) t /usr/bin/node;; esac; };',
].join(' ');

/** When there is no node, a gate hook blocks and says how to fix it. */
export const NO_NODE_BLOCKS =
  '[ -n "$n" ] || { echo "[gates] BLOCKED: the safety check cannot run. There is no node on ' +
  'PATH and no working one recorded in ~/.monomind/node-path. Fix it in a terminal where node ' +
  'works: mkdir -p ~/.monomind && node -p process.execPath > ~/.monomind/node-path (or start ' +
  'this app from a shell that has node on PATH)." >&2; exit 2; };';

/** When there is no node, every other hook does nothing. */
export const NO_NODE_QUIET = '[ -n "$n" ] || exit 0;';
