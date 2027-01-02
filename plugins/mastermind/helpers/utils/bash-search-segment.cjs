'use strict';
/**
 * Extract the grep/rg/ag/git-grep or find/fd segment from a shell command so
 * pre-bash monograph symbol hints only inspect that segment's own arguments —
 * never downstream pipe stages (`| head`, `| tail`, `| tee src/out.txt`) or
 * other compound segments (`&& echo ...`). Returns null when unsure so the
 * caller prints no symbol hint rather than guessing from unrelated segments.
 */

var scan = require('../handlers/bash-command-scan.cjs');

var GREP_CMDS = { grep: 1, egrep: 1, fgrep: 1, rg: 1, ag: 1 };
var FIND_CMDS = { find: 1, fd: 1 };
// Flags whose next token is a flag value, not the search pattern.
var GREP_VALUE_FLAGS = {
  '-f': 1, '--file': 1, '-g': 1, '--glob': 1, '--iglob': 1,
  '--include': 1, '--exclude': 1, '--exclude-dir': 1, '--exclude-from': 1,
  '-m': 1, '--max-count': 1, '-A': 1, '--after-context': 1,
  '-B': 1, '--before-context': 1, '-C': 1, '--context': 1,
  '-t': 1, '--type': 1, '-T': 1, '--type-not': 1, '--color': 1,
  '-d': 1, '--directories': 1, '-D': 1, '--devices': 1, '--label': 1,
};
// Combined short-flag clusters (boolean flags followed by a value-taking flag, e.g. `-rnA 3`).
var GREP_SHORT_VALUE_RE = /^-[rniEFPwxlLcHhoqsvIRuSU]+[fgmABCtTdD]$/;
// Combined short-flag clusters ending with `-e` (e.g. `-rne pattern`).
var GREP_SHORT_REGEXP_RE = /^-[rniEFPwxlLcHhoqsvIRuSU]+e$/;
// Git options that take a separate argument before the subcommand.
var GIT_VALUE_FLAGS = {
  '-C': 1, '-c': 1, '--git-dir': 1, '--work-tree': 1,
  '--namespace': 1, '--super-prefix': 1, '--config-env': 1,
};

function commandIndex(words) {
  for (var i = 0; i < words.length; i++) {
    if (!scan.ASSIGNMENT_WORD.test(words[i])) return i;
  }
  return -1;
}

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

/** Return `{ kind: 'grep' | 'find', args, rawArgs }` for the matching pipeline
 *  segment in `cmd`, or null when no direct segment runs grep/rg/ag/git-grep/find/fd
 *  or quotes are unbalanced. */
function extractSearchSegment(cmd) {
  if (typeof cmd !== 'string' || !cmd) return null;
  var parsed = scan.parse(cmd, true);
  if (!parsed || parsed.unterminated) return null;
  var segs = Array.isArray(parsed.segs) ? parsed.segs : [];
  var findSeg = null;
  for (var i = 0; i < segs.length; i++) {
    var seg = segs[i];
    var ci = commandIndex(seg.words);
    if (ci === -1) continue;
    var base = scan.basename(seg.words[ci]);
    if (GREP_CMDS[base]) {
      return { kind: 'grep', args: seg.words.slice(ci + 1), rawArgs: seg.raws.slice(ci + 1) };
    }
    if (base === 'git') {
      var si = gitSubcommandIndex(seg.words, ci);
      if (si !== -1 && seg.words[si] === 'grep') {
        return { kind: 'grep', args: seg.words.slice(si + 1), rawArgs: seg.raws.slice(si + 1) };
      }
    }
    if (!findSeg && FIND_CMDS[base]) {
      findSeg = { kind: 'find', args: seg.words.slice(ci + 1), rawArgs: seg.raws.slice(ci + 1) };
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
      if (GREP_SHORT_REGEXP_RE.test(a)) {
        if (i + 1 < args.length) {
          explicitPatterns.push({ val: args[i + 1], quoted: (rawArgs[i + 1] || '').indexOf('_q_') !== -1 });
          i++;
        }
        continue;
      }
      if (GREP_VALUE_FLAGS[a] || GREP_SHORT_VALUE_RE.test(a)) { i++; continue; }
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
