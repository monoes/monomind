/**
 * The shell a hook command uses to find `node` (see node-resolve.ts). No
 * imports: scripts/build-claude-plugin.mjs loads this file as it is.
 */

/**
 * POSIX shell snippet setting $n to `node`, else to a node found elsewhere,
 * else to nothing. With node on PATH it is one builtin. Otherwise it tries the
 * operator's record, then the usual install places, newest version first. A
 * candidate is an absolute path (`C:/…` only on Windows: elsewhere that is
 * relative to the project) to a program named node that answers `-v` with a
 * version the helpers run on. Runs inside `sh -c '…'`, so it holds no single
 * quote; no `case` inside `$( )`, which old bash misparses.
 */
export const RESOLVE_NODE_ASSIGN = [
  'n=node; command -v node >/dev/null 2>&1 || { n=; [ -z "$ZSH_VERSION" ] || setopt nonomatch;',
  't(){ [ -z "$n" ] && [ -f "$1" ] && [ -x "$1" ] || return 0;',
  'case "$("$1" -v </dev/null 2>/dev/null)" in v1[89].*|v[2-9][0-9].*) n="$1";; esac; };',
  'f="$HOME/.monomind/node-path";',
  '[ -f "$f" ] && [ -r "$f" ] && while IFS= read -r c || [ -n "$c" ]; do c="${c%[[:cntrl:]]}";',
  'case "$c" in */node|*/node.exe) case "$c" in /*) t "$c";;',
  '[A-Za-z]:/*) case "$(uname 2>/dev/null)" in MINGW*|MSYS*|CYGWIN*) t "$c";; esac;; esac;; esac;',
  'done <"$f";',
  'for c in /opt/homebrew/bin/node /usr/local/bin/node /usr/bin/node "$HOME/.volta/bin/node";',
  'do t "$c"; done;',
  // A glob lists versions oldest first; try them from the end.
  'r(){ i=$#; while [ "$i" -gt 0 ]; do eval "t \\"\\${$i}\\""; i=$((i-1)); done; };',
  'r "$HOME"/.nvm/versions/node/*/bin/node;',
  'r "$HOME/.local/share/fnm/node-versions"/*/installation/bin/node;',
  'r "$HOME/Library/Application Support/fnm/node-versions"/*/installation/bin/node;',
  'r "$HOME/.local/share/mise/installs/node"/*/bin/node; };',
].join(' ');

/** When there is no node, a gate hook blocks and says how to fix it. */
export const NO_NODE_BLOCKS =
  '[ -n "$n" ] || { echo "[gates] BLOCKED: the safety check cannot run. There is no node on ' +
  'PATH and no working one recorded in ~/.monomind/node-path. Fix it in a terminal where node ' +
  'works: mkdir -p ~/.monomind && node -p process.execPath > ~/.monomind/node-path (or start ' +
  'this app from a shell that has node on PATH)." >&2; exit 2; };';

/** When there is no node, every other hook does nothing. */
export const NO_NODE_QUIET = '[ -n "$n" ] || exit 0;';
