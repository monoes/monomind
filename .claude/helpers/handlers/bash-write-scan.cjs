/**
 * What a Bash command writes, for the gates: the text it puts into files
 * itself (secrets check) and whether it touches the operator's node record.
 *
 * Text comes from echo/printf arguments, `jq -n`, heredocs and here-strings,
 * and is followed through pipes (unless the next command consumes it),
 * `( … )` / `{ … }` / `if` / loop groups, `sh -c`, and variables assigned in
 * the same command. A group's redirect covers only what the group writes.
 *
 * Deliberately not read: `sed -i` and inline interpreter scripts (`python -c`,
 * `node -e`, …) — telling what they write means running their language.
 */

'use strict';

var scanner = require('./bash-command-scan.cjs');
var basename = scanner.basename;
var ASSIGNMENT_WORD = scanner.ASSIGNMENT_WORD;

var PRINTERS = /^(?:echo|printf|print)$/;
var SHELLS = /^(?:sh|bash|zsh|dash|ksh)$/;
// Commands that consume their input: what they print is not what they read.
var SWALLOWS = new RegExp('^(?:' + [
  'sh', 'bash', 'zsh', 'dash', 'ksh', 'eval', 'curl', 'wget', 'https?', 'xh', 'nc', 'ncat',
  'ssh', 'scp', 'sftp', 'rsync', 'docker', 'podman', 'kubectl', 'helm', 'gh', 'glab', 'aws',
  'gcloud', 'az', 'vercel', 'netlify', 'wrangler', 'fly', 'flyctl', 'heroku', 'git', 'go',
  'cargo', 'make', 'npm', 'pnpm', 'yarn', 'pip3?', 'psql', 'mysql', 'mariadb', 'sqlite3?',
  'redis-cli', 'mongo', 'mongosh', 'python[0-9.]*', 'node', 'nodejs', 'deno', 'bun', 'ruby',
  'perl', 'php', 'gpg', 'openssl', 'age', 'security', 'secret-tool', 'vault', 'op', 'pass',
  'sha[0-9]*sum', 'shasum', 'md5', 'md5sum', 'cksum', 'wc', 'test', 'read', 'mail',
  'sendmail', 'pbcopy', 'xclip',
].join('|') + ')$');
var KEYWORD = /^(?:then|do|else|elif|!|time|nohup|command|builtin)$/;
var OPENER = /^(?:\(|\{|if|while|until|for|select|case)$/;
var REDIRECT = /^(\d*|&)(>>?\|?|<)/;
var NOT_A_FILE = /^\/dev\/(?:null|stdout|stderr|tty)$/;
var VARIABLE = /\$(?:\{([A-Za-z_]\w*)(?::?[-=?+][^}$]*)?\}|([A-Za-z_]\w*))/g;
var RECORD = /(?:^|\/)\.monomind\/node-path$/i;
var RECORD_DIR = /(?:^|\/)\.monomind\/?$/i;
var MAX_EXPANSION = 65536;

function expand(word, state) {
  if (!state.vars.size || word.indexOf('$') === -1) return word;
  return word.replace(VARIABLE, function (match, braced, plain) {
    var value = state.vars.get(braced || plain);
    if (value === undefined || value.length > state.budget) return match;
    state.budget -= value.length;
    return value;
  });
}

function assign(word, state) {
  var eq = word.indexOf('=');
  var name = word.slice(0, eq).replace(/\+$/, '').replace(/\[.*$/, '');
  var value = expand(word.slice(eq + 1), state);
  state.vars.set(name, word[eq - 1] === '+' ? (state.vars.get(name) || '') + value : value);
}

/** The text in nested lists of strings; a list shared by two writes counts once. */
function flatten(nodes) {
  var out = [];
  var seen = new Set();
  var stack = [nodes];
  while (stack.length) {
    var node = stack.pop();
    if (typeof node === 'string') out.push(node);
    else if (!seen.has(node)) {
      seen.add(node);
      for (var k = node.length - 1; k >= 0; k--) stack.push(node[k]);
    }
  }
  return out;
}

/** What echo or printf prints. `printf` reuses its format while values remain. */
function printed(command, state) {
  var args = command.args;
  if (command.name !== 'printf') {
    var first = 0;
    while (/^-[neE]+$/.test(args[first] || '')) first++;
    return args.slice(first).join(' ');
  }
  var target = args[0] === '-v' ? args[1] : null;
  var rest = args.slice(target === null ? (args[0] === '--' ? 1 : 0) : 2);
  var format = rest[0] || '';
  var values = rest.slice(1);
  var used = 0;
  var lines = [];
  var fill = function (spec) {
    if (spec === '%%') return '%';
    return used < values.length ? values[used++] : '';
  };
  do {
    lines.push(format.replace(/%%|%[-+ #\d*]*(?:\.[\d*]+)?[a-zA-Z]/g, fill));
  } while (used && used < values.length && lines.length < 50);
  if (used < values.length) lines.push(values.slice(used).join(' '));
  var text = lines.join('\n');
  if (target === null) return text;
  state.vars.set(target, text);
  return '';
}

/** `sudo -u x env A=1 tee f` → `tee f`. */
function unwrap(command) {
  for (var layer = 0; layer < 5 && /^(?:sudo|doas|env|xargs)$/.test(command.name); layer++) {
    var args = command.args;
    var k = 0;
    while (k < args.length && (args[k][0] === '-' || ASSIGNMENT_WORD.test(args[k]))) {
      k += /^-[ughpCrtInP]$/.test(args[k]) ? 2 : 1;
    }
    command.name = basename(args[k] || '');
    command.args = args.slice(k + 1);
  }
}

/** Is `arg` a cluster of short options with `letter`? (One regex would backtrack.) */
function hasFlag(arg, letter) {
  return arg.indexOf(letter) !== -1 && /^-[a-z]+$/.test(arg);
}

/** Does jq put text of its own program or arguments into its output? */
function jqWrites(args) {
  return args.some(function (a) {
    return hasFlag(a, 'n') || /^--(?:null-input|arg|argjson)$/.test(a) ||
      /(?:^|[^=!<>])=(?!=)/.test(a);
  });
}

/** `\n` in a quoted printf format separates values, and the parser would drop
 *  the `\`. Unquoted, `\n` is just `n`; `\node-path` ends a Windows path. */
function spaceEscapes(cmd) {
  var out = '';
  var from = 0;
  var quote = '';
  for (var i = 0; i < cmd.length; i++) {
    var ch = cmd[i];
    if (ch === '\\' && quote && /[nrt]/.test(cmd[i + 1] || '') &&
        !/^node-path/i.test(cmd.substr(i + 1, 9))) {
      out += cmd.slice(from, i) + ' ';
      from = ++i + 1;
    } else if (ch === '\\' && quote === '"' && /[\w.]/.test(cmd[i + 1] || '')) {
      out += cmd.slice(from, i) + '\\\\'; // "C:\Users" keeps its backslash
      from = ++i;
    } else if (ch === '\\' && quote !== "'") i++;
    else if (quote ? ch === quote : ch === '"' || ch === "'") quote = quote ? '' : ch;
  }
  return out + cmd.slice(from);
}

function isRecord(path, state) {
  var normal = path.replace(/\\/g, '/').replace(/\/(?:\.?\/)+/g, '/');
  return RECORD.test(normal) || (state.inRecordDir && /^(?:\.\/)?node-path$/i.test(normal));
}

/** cp, mv, ln, rm: does it create, replace or remove the record? */
function changesRecord(command, state) {
  if (!/^(?:cp|mv|ln|install|rm|unlink|truncate)$/.test(command.name)) return false;
  var args = command.args;
  var t = args.indexOf('-t');
  var files = args.filter(function (a, k) { return a[0] !== '-' && !(t !== -1 && k === t + 1); });
  if (/^(?:rm|unlink|truncate|mv)$/.test(command.name) &&
      files.some(function (f) { return isRecord(f, state); })) return true;
  if (/^(?:rm|unlink|truncate)$/.test(command.name)) return false;
  var dest = t !== -1 ? args[t + 1] || '' : files.pop() || '';
  if (isRecord(dest, state)) return true;
  var intoDir = RECORD_DIR.test(dest) || (state.inRecordDir && dest === '.');
  return intoDir && files.some(function (f) { return /^node-path$/i.test(basename(f)); });
}

/** The script a shell runs from its arguments or its input, or none. */
function scriptsOf(command, input) {
  if (command.name === 'eval') return [command.args.join(' ')];
  if (!SHELLS.test(command.name)) return [];
  var c = command.args.findIndex(function (a) { return hasFlag(a, 'c'); });
  if (c === -1) {
    var file = command.args.some(function (a) { return a[0] !== '-'; });
    return file ? [] : flatten(input);
  }
  var script = command.args.slice(c + 1).find(function (a) { return a[0] !== '-'; });
  return script === undefined ? [] : [script];
}

/** Run one finished command: record what it writes, set what it passes on. */
function run(command, state, depth) {
  var name = command.name;
  if (name === null && !command.redirects.length && !command.group) {
    command.assigns.forEach(function (word) { assign(word, state); });
    return;
  }
  if (/^(?:export|local|declare|readonly|typeset)$/.test(name)) {
    command.args.forEach(function (a) { if (ASSIGNMENT_WORD.test(a)) assign(a, state); });
    return;
  }
  if (name === 'for' || name === 'select') {
    state.vars.set(command.args[0] || '', command.args.slice(2).join(' '));
    return;
  }
  unwrap(command);
  name = command.name;
  if (name === 'cd' || name === 'pushd') state.inRecordDir = RECORD_DIR.test(command.args[0] || '');

  var input = command.group || (state.carried.length ? [state.carried] : []);
  if (command.docs.length) input = input.concat(command.docs);
  var scripts = depth < 2 ? scriptsOf(command, input) : [];
  var scripted = scripts.map(function (script) {
    return scan(script, state.found, depth + 1, command.assigns);
  });
  var out;
  if (command.group) out = input;
  else if (PRINTERS.test(name)) out = [printed(command, state)];
  else if (scripted.length) out = scripted;
  else if (name === 'jq' && jqWrites(command.args)) {
    out = input.concat(command.args.join(' '));
  } else if (name !== null && SWALLOWS.test(name)) out = [];
  else out = input;

  var files = [];
  var gone = false; // stdout no longer reaches the next stage
  command.redirects.forEach(function (r) {
    var stdout = r.fd === '' || r.fd === '1' || r.fd === '&';
    var isFile = r.target[0] !== '&' && !NOT_A_FILE.test(r.target);
    if (isFile) files.push(r.target);
    if (stdout && !/^\/dev\/(?:stdout|tty)$/.test(r.target)) gone = true;
  });
  var toFile = command.redirects.some(function (r) {
    return r.fd !== '2' && r.target[0] !== '&' && !NOT_A_FILE.test(r.target);
  });
  var copies = [];
  if (name === 'tee') copies = command.args.filter(function (a) { return !/^-|^\/dev\//.test(a); });
  if (name === 'dd') {
    copies = command.args.filter(function (a) { return /^of=(?!\/dev\/)/.test(a); })
      .map(function (a) { return a.slice(3); });
  }
  if ((toFile || copies.length) && out.length) state.found.written.push(out);
  if (files.concat(copies).some(function (f) { return isRecord(f, state); }) ||
      changesRecord(command, state)) state.found.record = true;
  if (name === 'exec' && toFile && !command.args.length) state.execWrites = true;
  state.carried = gone ? [] : out;
}

/**
 * Walk `cmd`, adding to `found` what it writes. Returns what it prints.
 * `assigns` are the `NAME=value` words in front of the shell that runs it.
 */
function scan(cmd, found, depth, assigns) {
  var parsed = scanner.parse(spaceEscapes(cmd), true);
  var owned = new Map();
  parsed.heredocs.forEach(function (h) {
    if (!owned.has(h.owner)) owned.set(h.owner, []);
    owned.get(h.owner).push(h);
  });
  var state = {
    found: found, vars: new Map(), budget: MAX_EXPANSION, carried: [], out: [], outer: [],
    execWrites: false, inRecordDir: false,
  };
  (assigns || []).forEach(function (word) { assign(word, state); });
  var pipeline = -1;
  var docs = [];
  var command = null;
  var next = function (group) {
    command = { name: null, args: [], assigns: [], redirects: [], docs: [], group: group };
  };
  var flush = function () {
    if (!state.carried.length) return;
    state.out.push(state.carried);
    if (state.execWrites) found.written.push(state.carried);
    state.carried = [];
  };
  var finish = function () {
    if (command.name === null && !command.redirects.length && !command.group &&
        !command.assigns.length && !docs.length) return;
    command.docs = docs;
    docs = [];
    run(command, state, depth);
  };
  var open = function (kind) {
    state.outer.push({ out: state.out, kind: kind });
    state.out = [];
  };
  var close = function () {
    // `{ …; } <<EOF`: the document belongs to the group, not to its last command.
    var groupDocs = command.name === null && !command.redirects.length && !command.group ? docs : [];
    if (groupDocs.length) docs = [];
    finish();
    flush();
    var group = state.out;
    state.out = (state.outer.pop() || { out: [] }).out;
    if (groupDocs.length) docs = groupDocs;
    next(group);
  };

  parsed.segs.forEach(function (seg, index) {
    if (seg.pipeline !== pipeline) { flush(); pipeline = seg.pipeline; }
    docs = (owned.get(index) || []).map(function (h) {
      return h.quoted ? h.raw || '' : expand(h.raw || '', state);
    });
    next();
    for (var k = 0; k < seg.words.length; k++) {
      var word = seg.words[k];
      var raw = seg.raws[k];
      var redirect = REDIRECT.exec(raw);
      if (redirect) {
        var target = word.slice(redirect[0].length) || seg.words[++k] || '';
        if (target[0] === '&' && redirect[2] !== '<') { // `>&2` copies, `>& file` writes
          var to = target.slice(1) || seg.words[++k] || '';
          target = /^(?:\d+-?|-)$/.test(to) ? '&' + to : to;
          if (target[0] !== '&' && !redirect[1]) redirect[1] = '&';
        }
        if (redirect[2] !== '<') command.redirects.push({ fd: redirect[1], target: expand(target, state) });
      } else if (raw === ')' && (state.outer[state.outer.length - 1] || {}).kind === 'case') {
        next(); // the end of a `case` pattern
      } else if (raw === ')' || raw === '}' ||
          (command.name === null && /^(?:fi|done|esac)$/.test(raw))) {
        close();
      } else if (raw === '(' || raw === '{') {
        finish();
        next();
        open(raw);
      } else if (command.name !== null) {
        var value = expand(word, state);
        if (seg.heres[k]) docs.push(value);
        else command.args.push(value);
      } else if (seg.heres[k]) {
        docs.push(expand(word, state));
      } else if (OPENER.test(raw)) {
        open(raw);
        if (raw === 'for' || raw === 'select' || raw === 'case') command.name = raw;
      } else if (ASSIGNMENT_WORD.test(raw)) {
        command.assigns.push(word);
      } else if (!KEYWORD.test(raw)) {
        if (command.group) next(); // `(pattern) command` in a `case`
        command.name = basename(expand(word, state));
      }
    }
    finish();
  });
  flush();
  while (state.outer.length) {
    var inner = state.out;
    state.out = state.outer.pop().out;
    state.out.push(inner);
  }
  return state.out;
}

/**
 * The text the command itself puts into files. What it reads from a file, or
 * hands to a program that consumes it, is not included.
 */
function writtenContent(cmd) {
  if (typeof cmd !== 'string' || !/>|\btee\b|\bof=/.test(cmd)) return [];
  var found = { written: [], record: false };
  scan(cmd, found, 0);
  return flatten(found.written);
}

/** True when the command writes, replaces or removes `~/.monomind/node-path`. */
function writesNodeRecord(cmd) {
  if (typeof cmd !== 'string' || !/node-path|monomind/i.test(cmd.replace(/["'\\]/g, ''))) return false;
  var found = { written: [], record: false };
  scan(cmd, found, 0);
  return found.record;
}

module.exports = { writtenContent: writtenContent, writesNodeRecord: writesNodeRecord };
