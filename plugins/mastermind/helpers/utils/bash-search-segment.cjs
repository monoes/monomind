'use strict';
/**
 * Extract the grep/rg/ag/git-grep or find/fd segment from a shell command so
 * pre-bash monograph hints only inspect that segment's own arguments — never
 * downstream pipe stages (`| head`, `| tail`, `| tee src/out.txt`) or other
 * compound segments (`&& echo ...`), while still detecting wrapped, compound,
 * negated, subshell, and command-substitution forms (`sudo grep`, `timeout 5 rg`,
 * `xargs grep`, `command`/`time grep`, `for ...; do grep`, `if grep`, `! grep`,
 * `bash -c "grep ..."`, `find ... | xargs grep ...`).
 */

var scan = require('../handlers/bash-command-scan.cjs');

var GREP_CMDS = { grep: 1, egrep: 1, fgrep: 1, rg: 1, ag: 1 };
var FIND_CMDS = { find: 1, fd: 1 };
var SHELL_CMDS = { sh: 1, bash: 1, zsh: 1, dash: 1, ksh: 1, mksh: 1, ash: 1, fish: 1 };
var SHELL_KEYWORDS = {
  if: 1, elif: 1, then: 1, else: 1, do: 1, while: 1, until: 1,
  '!': 1, coproc: 1, '{': 1, '}': 1, '(': 1, ')': 1,
};
// Flags whose next token is a flag value, not the search pattern.
var GREP_VALUE_FLAGS = {
  '-f': 1, '--file': 1, '-g': 1, '--glob': 1, '--iglob': 1,
  '--include': 1, '--exclude': 1, '--exclude-dir': 1, '--exclude-from': 1,
  '-m': 1, '--max-count': 1, '-A': 1, '--after-context': 1,
  '-B': 1, '--before-context': 1, '-C': 1, '--context': 1,
  '-t': 1, '--type': 1, '-T': 1, '--type-not': 1, '--color': 1,
  '-d': 1, '--directories': 1, '-D': 1, '--devices': 1, '--label': 1,
};
// Git options that take a separate argument before the subcommand.
var GIT_VALUE_FLAGS = {
  '-C': 1, '-c': 1, '--git-dir': 1, '--work-tree': 1,
  '--namespace': 1, '--super-prefix': 1, '--config-env': 1,
};
// Wrapper commands that forward execution to a following command word.
// `valueFlags`: options that consume the next word; `positional`: number of
// positional arguments consumed before the wrapped command (e.g. timeout <dur>).
var WRAPPER_SPECS = {
  sudo: {
    valueFlags: { '-u': 1, '-g': 1, '-C': 1, '-D': 1, '-h': 1, '-p': 1, '-r': 1, '-t': 1, '-T': 1, '-U': 1, '-R': 1 },
    allowAssign: true,
  },
  doas: { valueFlags: { '-u': 1, '-C': 1 } },
  time: { valueFlags: { '-f': 1, '-o': 1 } },
  builtin: { valueFlags: {} },
  nohup: { valueFlags: {} },
  exec: { valueFlags: { '-a': 1 } },
  setsid: { valueFlags: {} },
  unbuffer: { valueFlags: {} },
  caffeinate: { valueFlags: { '-t': 1, '-w': 1 } },
  nice: { valueFlags: { '-n': 1, '--adjustment': 1 } },
  ionice: { valueFlags: { '-c': 1, '-n': 1, '-p': 1, '-P': 1, '-u': 1, '--class': 1, '--classdata': 1 } },
  stdbuf: { valueFlags: { '-i': 1, '-o': 1, '-e': 1, '--input': 1, '--output': 1, '--error': 1 } },
  timeout: { valueFlags: { '-k': 1, '-s': 1, '--kill-after': 1, '--signal': 1 }, positional: 1 },
  xargs: {
    valueFlags: {
      '-a': 1, '-d': 1, '-E': 1, '-e': 1, '-I': 1, '-L': 1, '-l': 1,
      '-n': 1, '-P': 1, '-s': 1, '-S': 1, '-J': 1,
      '--arg-file': 1, '--delimiter': 1, '--eof': 1, '--replace': 1,
      '--max-lines': 1, '--max-args': 1, '--max-procs': 1, '--max-chars': 1,
      '--process-slot-var': 1,
    },
  },
  watch: { valueFlags: { '-n': 1, '--interval': 1 }, recurseIfSingle: true },
  parallel: {
    valueFlags: {
      '-j': 1, '--jobs': 1, '-n': 1, '-N': 1, '-k': 1, '-I': 1, '-d': 1,
      '--colsep': 1, '--tagstring': 1, '-S': 1, '--sshlogin': 1,
      '--results': 1, '--joblog': 1,
    },
    stopAt: ':::',
    recurseIfSingle: true,
  },
  chrt: { valueFlags: { '-p': 1, '--pid': 1 }, positional: 1 },
  taskset: { valueFlags: { '-c': 1, '--cpu-list': 1, '-p': 1 }, positional: 1 },
};
var MAX_DEPTH = 8;

function gitSubcommandIndex(words, gitIdx) {
  for (var i = gitIdx + 1; i < words.length; i++) {
    var w = words[i];
    if (w === '--') return -1;
    if (GIT_VALUE_FLAGS[w]) { i++; continue; }
    if (w.charAt(0) === '-') continue;
    return i;
  }
  return -1;
}

function skipWrapperArgs(words, startIdx, spec) {
  var i = startIdx;
  var vf = spec.valueFlags || {};
  while (i < words.length) {
    var w = words[i];
    if (w === '--') { i++; break; }
    if (spec.allowAssign && scan.ASSIGNMENT_WORD.test(w)) { i++; continue; }
    if (w.charAt(0) === '-' && w.length > 1) {
      i += vf[w] ? 2 : 1;
      continue;
    }
    break;
  }
  if (spec.positional) i += spec.positional;
  return i;
}

/** Extract `-c <cmd>` string from shell invocations like `bash -c "..."` or `sh -lc "..."`. */
function extractShellDashC(words, startIdx) {
  for (var i = startIdx; i < words.length; i++) {
    var w = words[i];
    if (w === '--') return null;
    if (w === '-o' || w === '+o') { i++; continue; }
    if (w === '-c' || (w.charAt(0) === '-' && w.charAt(1) !== '-' && /^-[a-zA-Z]*c[a-zA-Z]*$/.test(w))) {
      var next = i + 1;
      if (next < words.length && words[next] === '--') next++;
      return next < words.length ? words[next] : null;
    }
    if (w.charAt(0) !== '-' && w.charAt(0) !== '+') return null;
  }
  return null;
}

/** Inspect `find ... -exec grep ... \;` or `fd -x grep ...` for an embedded grep command. */
function extractFindExecGrep(base, args, rawArgs, depth) {
  var flags = base === 'find'
    ? { '-exec': 1, '-execdir': 1, '-ok': 1, '-okdir': 1 }
    : { '-x': 1, '-X': 1, '--exec': 1, '--exec-batch': 1 };
  for (var i = 0; i < args.length; i++) {
    if (!flags[args[i]]) continue;
    var subWords = [];
    var subRaws = [];
    for (var j = i + 1; j < args.length; j++) {
      if (args[j] === ';' || args[j] === '+' || args[j] === '\\;') break;
      subWords.push(args[j]);
      subRaws.push(rawArgs[j] || '');
    }
    var inner = matchSegmentWords(subWords, subRaws, depth + 1);
    if (inner && inner.kind === 'grep') return inner;
  }
  return null;
}

/** Walk leading keywords, assignments, redirections, and wrappers in one segment. */
function matchSegmentWords(words, raws, depth) {
  if (depth > MAX_DEPTH || !words || words.length === 0) return null;
  var i = 0;
  var steps = 0;
  while (i < words.length && steps++ < 32) {
    var w = words[i];
    if (!w) { i++; continue; }
    if (SHELL_KEYWORDS[w] || scan.ASSIGNMENT_WORD.test(w)) { i++; continue; }
    // Leading redirections (`</dev/null grep ...`, `< f grep ...`, `2>/dev/null grep ...`).
    if (/^(?:\d*[<>]+&?)$/.test(w)) { i += 2; continue; }
    if (/^(?:\d*[<>]+&?\S+)$/.test(w)) { i++; continue; }

    var base = scan.basename(w);
    if (GREP_CMDS[base]) {
      return { kind: 'grep', args: words.slice(i + 1), rawArgs: raws.slice(i + 1) };
    }
    if (base === 'git') {
      var si = gitSubcommandIndex(words, i);
      if (si !== -1 && words[si] === 'grep') {
        return { kind: 'grep', args: words.slice(si + 1), rawArgs: raws.slice(si + 1) };
      }
      return null;
    }
    if (FIND_CMDS[base]) {
      var fArgs = words.slice(i + 1);
      var fRaws = raws.slice(i + 1);
      var execGrep = extractFindExecGrep(base, fArgs, fRaws, depth);
      if (execGrep) return execGrep;
      return { kind: 'find', args: fArgs, rawArgs: fRaws };
    }
    if (base === 'command') {
      var j = i + 1;
      while (j < words.length && words[j].charAt(0) === '-') {
        if (words[j] === '--') { j++; break; }
        // `command -v grep` / `command -V grep` queries path, does not execute.
        if (/^-[a-zA-Z]*[vV]/.test(words[j])) return null;
        j++;
      }
      i = j;
      continue;
    }
    if (base === 'env') {
      var ej = i + 1;
      while (ej < words.length) {
        var ew = words[ej];
        if (ew === '--') { ej++; break; }
        if (ew === '-S' || ew === '--split-string') {
          return ej + 1 < words.length ? extractSearchSegment(words[ej + 1], depth + 1) : null;
        }
        if (ew.indexOf('--split-string=') === 0) {
          return extractSearchSegment(ew.slice('--split-string='.length), depth + 1);
        }
        if (ew === '-u' || ew === '-C' || ew === '-P' || ew === '--unset' || ew === '--chdir') {
          ej += 2; continue;
        }
        if (ew.charAt(0) === '-' && ew.length > 1) { ej++; continue; }
        if (scan.ASSIGNMENT_WORD.test(ew)) { ej++; continue; }
        break;
      }
      i = ej;
      continue;
    }
    if (SHELL_CMDS[base]) {
      var shellCmd = extractShellDashC(words, i + 1);
      return shellCmd ? extractSearchSegment(shellCmd, depth + 1) : null;
    }
    if (base === 'su' || base === 'runuser') {
      for (var sj = i + 1; sj < words.length; sj++) {
        if ((words[sj] === '-c' || words[sj] === '--command') && sj + 1 < words.length) {
          return extractSearchSegment(words[sj + 1], depth + 1);
        }
        if (words[sj].indexOf('--command=') === 0) {
          return extractSearchSegment(words[sj].slice('--command='.length), depth + 1);
        }
      }
      return null;
    }
    if (base === 'flock') {
      var fj = i + 1;
      while (fj < words.length && words[fj].charAt(0) === '-') {
        if (words[fj] === '--') { fj++; break; }
        if (words[fj] === '-c' || words[fj] === '--command') {
          return fj + 1 < words.length ? extractSearchSegment(words[fj + 1], depth + 1) : null;
        }
        fj += (words[fj] === '-w' || words[fj] === '--timeout' || words[fj] === '-E') ? 2 : 1;
      }
      i = fj + 1; // skip lockfile
      continue;
    }
    if (base === 'eval') {
      var ev = i + 1;
      if (ev < words.length && words[ev] === '--') ev++;
      if (ev >= words.length) return null;
      if (words.length - ev === 1 || (raws[ev] && raws[ev].indexOf('_q_') !== -1)) {
        return extractSearchSegment(words.slice(ev).join(' '), depth + 1);
      }
      i = ev;
      continue;
    }
    if (WRAPPER_SPECS[base]) {
      var spec = WRAPPER_SPECS[base];
      var nextIdx = skipWrapperArgs(words, i + 1, spec);
      if (spec.stopAt) {
        var cut = words.indexOf(spec.stopAt, nextIdx);
        if (cut !== -1) {
          words = words.slice(nextIdx, cut);
          raws = raws.slice(nextIdx, cut);
          nextIdx = 0;
        }
      }
      if (spec.recurseIfSingle && words.length - nextIdx === 1 && nextIdx < words.length) {
        return extractSearchSegment(words[nextIdx], depth + 1);
      }
      i = nextIdx;
      continue;
    }
    return null;
  }
  return null;
}

/** Extract executable `$(...)`, `<(...)`, `>(...)`, and backtick substitutions
 *  from `cmd`, ignoring single-quoted literals. */
function extractSubstitutions(cmd) {
  var subs = [];
  var inSingle = false;
  var inDouble = false;
  var n = cmd.length;
  for (var i = 0; i < n; i++) {
    var ch = cmd[i];
    if (ch === '\\' && !inSingle) { i++; continue; }
    if (ch === "'" && !inDouble) { inSingle = !inSingle; continue; }
    if (ch === '"' && !inSingle) { inDouble = !inDouble; continue; }
    if (inSingle) continue;
    if ((ch === '$' || (!inDouble && (ch === '<' || ch === '>'))) && cmd[i + 1] === '(' && cmd[i + 2] !== '(') {
      var depth = 1;
      var j = i + 2;
      var subSingle = false;
      var subDouble = false;
      while (j < n && depth > 0) {
        var c = cmd[j];
        if (c === '\\' && !subSingle) { j += 2; continue; }
        if (c === "'" && !subDouble) subSingle = !subSingle;
        else if (c === '"' && !subSingle) subDouble = !subDouble;
        else if (!subSingle && !subDouble) {
          if (c === '(') depth++;
          else if (c === ')') depth--;
        }
        j++;
      }
      if (depth === 0) subs.push(cmd.slice(i + 2, j - 1));
      i = j - 1;
    } else if (ch === '`') {
      var end = i + 1;
      while (end < n && cmd[end] !== '`') {
        if (cmd[end] === '\\') end++;
        end++;
      }
      if (end < n) subs.push(cmd.slice(i + 1, end));
      i = end;
    }
  }
  return subs;
}

/** Return `{ kind: 'grep' | 'find', args, rawArgs }` for the matching pipeline
 *  segment in `cmd`, or null when no segment runs grep/rg/ag/git-grep/find/fd. */
function extractSearchSegment(cmd, depth) {
  depth = depth || 0;
  if (depth > MAX_DEPTH || typeof cmd !== 'string' || !cmd) return null;
  var parsed = scan.parse(cmd);
  var segs = parsed && Array.isArray(parsed.segs) ? parsed.segs : [];
  var findSeg = null;
  for (var i = 0; i < segs.length; i++) {
    var seg = segs[i];
    var matched = matchSegmentWords(seg.words, seg.raws, depth);
    if (!matched) continue;
    if (matched.kind === 'grep') return matched;
    if (!findSeg) findSeg = matched;
  }
  if (parsed && parsed.dynamic) {
    var subs = extractSubstitutions(cmd);
    for (var s = 0; s < subs.length; s++) {
      var subMatch = extractSearchSegment(subs[s], depth + 1);
      if (!subMatch) continue;
      if (subMatch.kind === 'grep') return subMatch;
      if (!findSeg) findSeg = subMatch;
    }
  }
  return findSeg;
}

function isUsableQuotedPattern(q) {
  return q.length >= 3 && q.length <= 80 && /[a-zA-Z]/.test(q) && !/^[!*.]/.test(q) && !/[*?{}]/.test(q);
}

/** Extract the search pattern from a grep segment's own arguments. */
function extractGrepPattern(seg) {
  if (!seg || seg.kind !== 'grep') return null;
  var args = seg.args || [];
  var rawArgs = seg.rawArgs || [];
  var explicitPatterns = [];
  var positional = [];
  var afterDoubleDash = false;
  for (var i = 0; i < args.length; i++) {
    var a = args[i];
    var r = rawArgs[i] || '';
    if (!afterDoubleDash) {
      if (a === '--') { afterDoubleDash = true; continue; }
      if (a === '-e' || a === '--regexp') {
        if (i + 1 < args.length) {
          explicitPatterns.push({ val: args[i + 1], quoted: (rawArgs[i + 1] || '').indexOf('_q_') !== -1 });
          i++;
        }
        continue;
      }
      if (a.indexOf('--regexp=') === 0) {
        explicitPatterns.push({ val: a.slice('--regexp='.length), quoted: r.indexOf('_q_') !== -1 });
        continue;
      }
      if (a.length > 2 && a.indexOf('-e') === 0) {
        explicitPatterns.push({ val: a.slice(2), quoted: r.indexOf('_q_') !== -1 });
        continue;
      }
      if (GREP_VALUE_FLAGS[a]) { i++; continue; }
      if (a.charAt(0) === '-') continue;
    }
    positional.push({ val: a, quoted: r.indexOf('_q_') !== -1 });
  }

  // Prefer an explicit `-e` / `--regexp` pattern; otherwise the first positional
  // argument (the pattern, never a trailing path argument).
  var candidates = explicitPatterns.length > 0 ? explicitPatterns : positional.slice(0, 1);
  for (var c = 0; c < candidates.length; c++) {
    var item = candidates[c];
    if (item.quoted) {
      if (isUsableQuotedPattern(item.val)) return item.val;
    } else if (/^[a-zA-Z_$][a-zA-Z0-9_$-]*[a-zA-Z0-9]$/.test(item.val) && item.val.length >= 3 && item.val.length <= 80) {
      return item.val;
    }
  }
  return null;
}

/** Extract a source directory scope (`src/...` or `packages/...`) from a grep
 *  segment's own arguments only. */
function extractGrepDirScope(seg) {
  if (!seg || seg.kind !== 'grep') return null;
  var args = seg.args || [];
  for (var i = 0; i < args.length; i++) {
    if (args[i].charAt(0) === '-') continue;
    var m = args[i].match(/\b(src|packages(?:\/[a-zA-Z0-9_@/-]*)?)\//);
    if (m) return m[1].replace(/\/$/, '');
  }
  return null;
}

/** Extract `-name <filename>` from a find/fd segment's own arguments only. */
function extractFindName(seg) {
  if (!seg || seg.kind !== 'find') return null;
  var args = seg.args || [];
  for (var i = 0; i < args.length - 1; i++) {
    if (args[i] === '-name' || args[i] === '-iname') {
      var val = args[i + 1];
      if (/^[^*?]+\.[a-z]+$/.test(val)) return val;
    }
  }
  return null;
}

/** Extract core identifier from `-name "*worker*"` in a find/fd segment only. */
function extractFindWildcardCore(seg) {
  if (!seg || seg.kind !== 'find') return null;
  var args = seg.args || [];
  for (var i = 0; i < args.length - 1; i++) {
    if (args[i] === '-name' || args[i] === '-iname') {
      var m = args[i + 1].match(/^[*]?([a-zA-Z][a-zA-Z0-9_-]{3,})[*]?(?:\.[a-z]+)?$/);
      if (m) return m[1];
    }
  }
  return null;
}

/** Extract a source directory scope (`src`, `packages`, `lib`, `app`) from a
 *  find/fd segment's own arguments only. */
function extractFindDirScope(seg) {
  if (!seg || seg.kind !== 'find') return null;
  var args = seg.args || [];
  for (var i = 0; i < args.length; i++) {
    var a = args[i];
    if (a.charAt(0) === '-') break;
    var m = a.match(/^(\S*(?:src|packages|lib|app)[a-zA-Z0-9_@/-]*)$/);
    if (m) return m[1];
  }
  return null;
}

module.exports = {
  extractSearchSegment: extractSearchSegment,
  extractGrepPattern: extractGrepPattern,
  extractGrepDirScope: extractGrepDirScope,
  extractFindName: extractFindName,
  extractFindWildcardCore: extractFindWildcardCore,
  extractFindDirScope: extractFindDirScope,
};
