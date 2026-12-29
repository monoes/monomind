/**
 * Decision helpers for interactive confirmation and lease-protected pushes
 * on the PreToolUse pre-bash destructive-ops gate.
 *
 * Loaded optionally by gates-handler.cjs: when this module is absent or fails
 * to load, every built-in destructive pattern match stays blocked.
 */

'use strict';

const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const INTERACTIVE_CLAUDE_ENTRYPOINTS = new Set(['cli', 'claude-vscode', 'claude-desktop']);
const MAX_GIT_SCAN_DEPTH = 3;
const MAX_GIT_SCAN_ENTRIES = 2000;

// Single plain-command allowlist: no separators, redirections, heredocs,
// substitutions, variables, globs, braces, backslashes, comments, negation,
// or control characters.
const PLAIN_CMD_FORBIDDEN = /[;&|\r\n<>`$\(\){}\\\x00-\x08\x0b-\x1f\x7f#!*?[\]]/;
const SAFE_RM_LONG_FLAGS = new Set(['--recursive', '--force', '--interactive', '--verbose', '--dir']);
const SAFE_GIT_PUSH_FLAGS = new Set([
  '-u', '--set-upstream', '--tags', '--follow-tags',
  '-q', '--quiet', '-v', '--verbose', '-n', '--dry-run',
  '--no-verify', '--atomic', '--porcelain',
  '--progress', '--no-progress', '-4', '--ipv4', '-6', '--ipv6',
]);
const FORCE_WITH_LEASE_FLAG = /^--force-with-lease(?:=[^-:\s]\S*)?$/;

function isInteractiveClaudeSession(env, hookInput) {
  env = env || process.env;
  if (String(env.MONOMIND_HOOK_HOST || '').trim().toLowerCase() !== 'claude') return false;
  var ci = String(env.CI || '').trim().toLowerCase();
  if (env.MONOMIND_ORG_ROLE || env.MONOMIND_ORG_NAME || env.MONOMIND_ORG_RUN ||
      env.MONOMIND_SDK_AGENT || env.MONOMIND_AGENT_EXEC ||
      (ci !== '' && ci !== '0' && ci !== 'false')) {
    return false;
  }
  var entrypoint = String(env.CLAUDE_CODE_ENTRYPOINT || '').trim().toLowerCase();
  if (!INTERACTIVE_CLAUDE_ENTRYPOINTS.has(entrypoint)) return false;
  var mode = String((hookInput && (hookInput.permission_mode || hookInput.permissionMode)) || '');
  return mode !== 'dontAsk';
}

function tokenizePlainCommand(cmd) {
  if (typeof cmd !== 'string' || !cmd.trim() || PLAIN_CMD_FORBIDDEN.test(cmd)) return null;
  var tokens = [];
  var i = 0;
  var n = cmd.length;
  while (i < n) {
    while (i < n && (cmd[i] === ' ' || cmd[i] === '\t')) i++;
    if (i >= n) break;
    var value = '';
    var quoted = false;
    while (i < n && cmd[i] !== ' ' && cmd[i] !== '\t') {
      var ch = cmd[i];
      if (ch === "'" || ch === '"') {
        quoted = true;
        i++;
        while (i < n && cmd[i] !== ch) value += cmd[i++];
        if (i >= n) return null;
        i++;
      } else {
        value += ch;
        i++;
      }
    }
    tokens.push({ value: value, quoted: quoted });
  }
  return tokens.length > 0 ? tokens : null;
}

/**
 * Classify a single plain `git push` token list:
 *   - 'allow' for --force-with-lease / --force-if-includes without --force, -f,
 *     --mirror, --delete, -d, --prune, or any '+' / ':' refspec.
 *   - 'ask' for --force in the same plain shape (and no lease flag).
 *   - null otherwise (keep blocked).
 */
function classifyPlainGitPush(tokens) {
  if (!tokens || tokens.length < 3 || tokens[0].quoted || tokens[1].quoted) return null;
  if (tokens[0].value !== 'git' || tokens[1].value !== 'push') return null;

  var hasForce = false;
  var hasLease = false;
  var endOpts = false;
  for (var p = 2; p < tokens.length; p++) {
    var pt = tokens[p];
    if (!endOpts && !pt.quoted && pt.value === '--') { endOpts = true; continue; }
    if (!endOpts && pt.value[0] === '-') {
      if (pt.quoted) return null;
      if (pt.value === '--force') { hasForce = true; continue; }
      if (pt.value === '--force-if-includes' || FORCE_WITH_LEASE_FLAG.test(pt.value)) {
        hasLease = true;
        continue;
      }
      if (SAFE_GIT_PUSH_FLAGS.has(pt.value) || /^-[uvqn46]+$/.test(pt.value)) continue;
      return null;
    }
    var val = pt.value;
    if (!val || /\s/.test(val) || /^[-+:=~]/.test(val)) return null;
  }

  if (hasLease && !hasForce) return 'allow';
  if (hasForce && !hasLease) return 'ask';
  return null;
}

function isSafeLeaseForcePush(cmd) {
  return classifyPlainGitPush(tokenizePlainCommand(cmd)) === 'allow';
}

function isSameOrInside(root, target) {
  var rel = path.relative(root, target);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

function isStrictlyInside(root, target) {
  var rel = path.relative(root, target);
  return !!(rel && rel !== '.' && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

function hasGitSegment(p) {
  return p.split(/[\\/]+/).some(function (seg) { return seg.toLowerCase() === '.git'; });
}

function resolveValidatedDirs(projectRoot, payloadCwd) {
  if (!projectRoot || typeof projectRoot !== 'string') return null;
  if (!payloadCwd || typeof payloadCwd !== 'string' || !path.isAbsolute(payloadCwd)) return null;
  try {
    var realRoot = fs.realpathSync(projectRoot);
    var realCwd = fs.realpathSync(payloadCwd);
    if (!fs.statSync(realRoot).isDirectory() || !fs.statSync(realCwd).isDirectory()) return null;
    if (realRoot === path.parse(realRoot).root) return null;
    if (!isSameOrInside(realRoot, realCwd)) return null;
    if (hasGitSegment(path.relative(realRoot, realCwd))) return null;
    return { realRoot: realRoot, realCwd: realCwd };
  } catch (e) {
    return null;
  }
}

function resolveSafeRelativeProjectPath(arg, dirs) {
  if (!arg || typeof arg !== 'string') return null;
  if (/^[/=-]|^[A-Za-z]:/.test(arg)) return null;
  if (arg.indexOf('~') !== -1 || arg.indexOf('^') !== -1 || arg.indexOf('..') !== -1 || arg.indexOf('\\') !== -1) return null;
  var rawSegs = arg.split('/');
  for (var s = 1; s < rawSegs.length; s++) {
    if (rawSegs[s] === '.') return null;
  }
  var cleanSegs = rawSegs.filter(function (seg) { return seg !== '' && seg !== '.'; });
  if (cleanSegs.length === 0) return null;
  if (cleanSegs.some(function (seg) { return seg.toLowerCase() === '.git'; })) return null;

  var cur = dirs.realCwd;
  var hasTrailingSlash = arg.endsWith('/');
  for (var i = 0; i < cleanSegs.length; i++) {
    var next = path.join(cur, cleanSegs[i]);
    var isParent = i < cleanSegs.length - 1 || hasTrailingSlash;
    var st;
    try { st = fs.lstatSync(next); } catch (e) {
      if (e && e.code === 'ENOENT') {
        for (var r = i; r < cleanSegs.length; r++) cur = path.join(cur, cleanSegs[r]);
        break;
      }
      return null;
    }
    if (isParent || st.isSymbolicLink()) {
      var realNext;
      try { realNext = fs.realpathSync(next); } catch (e) { return null; }
      if (!isSameOrInside(dirs.realRoot, realNext)) return null;
      if (hasGitSegment(path.relative(dirs.realRoot, realNext))) return null;
      cur = realNext;
    } else {
      cur = next;
    }
  }

  if (!isStrictlyInside(dirs.realRoot, cur)) return null;
  if (hasGitSegment(path.relative(dirs.realRoot, cur))) return null;
  if (isSameOrInside(cur, dirs.realCwd)) return null;
  return cur;
}

/**
 * True when `targetPath` is or contains a `.git` entry at its top (depth 0) or
 * up to MAX_GIT_SCAN_DEPTH (3) levels down, or when scanning exceeds
 * MAX_GIT_SCAN_ENTRIES (2,000) entries or fails with a non-ENOENT error.
 */
function containsGitRepo(targetPath, budget) {
  var st;
  try { st = fs.lstatSync(targetPath); } catch (e) { return !(e && e.code === 'ENOENT'); }
  if (!st.isDirectory()) return false;

  var queue = [{ dir: targetPath, depth: 0 }];
  for (var head = 0; head < queue.length; head++) {
    var item = queue[head];
    var entries;
    try { entries = fs.readdirSync(item.dir, { withFileTypes: true }); } catch (e) { return true; }
    for (var i = 0; i < entries.length; i++) {
      if (budget.seen >= MAX_GIT_SCAN_ENTRIES) return true;
      budget.seen++;
      var entry = entries[i];
      if (entry.name.toLowerCase() === '.git') return true;
      if (item.depth < MAX_GIT_SCAN_DEPTH && entry.isDirectory()) {
        queue.push({ dir: path.join(item.dir, entry.name), depth: item.depth + 1 });
      }
    }
  }
  return false;
}

function isRepoAndProjectTop(dirs, env) {
  if (dirs.realCwd !== dirs.realRoot) return false;
  var e = env || process.env;
  if (e.GIT_DIR || e.GIT_WORK_TREE) return false;
  var st;
  try { st = fs.lstatSync(path.join(dirs.realCwd, '.git')); } catch (err) { return false; }
  if (st.isSymbolicLink() || (!st.isDirectory() && !st.isFile())) return false;
  try {
    var top = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd: dirs.realCwd,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 1000,
      env: Object.assign({}, e, { GIT_OPTIONAL_LOCKS: '0' }),
    }).trim();
    return !!top && fs.realpathSync(top) === dirs.realCwd;
  } catch (err) {
    return false;
  }
}

function isAskEligibleRm(tokens, dirs) {
  var hasRecursive = false;
  var endOpts = false;
  var operands = [];
  for (var k = 1; k < tokens.length; k++) {
    var tok = tokens[k];
    if (!endOpts && operands.length === 0 && !tok.quoted && tok.value === '--') { endOpts = true; continue; }
    if (!endOpts && operands.length === 0 && tok.value.length > 1 && tok.value[0] === '-') {
      if (tok.quoted) return false;
      if (/^-[rRfiIvPd]+$/.test(tok.value)) {
        if (/[rR]/.test(tok.value)) hasRecursive = true;
        continue;
      }
      if (SAFE_RM_LONG_FLAGS.has(tok.value)) {
        if (tok.value === '--recursive') hasRecursive = true;
        continue;
      }
      return false;
    }
    if (!endOpts && tok.value.length > 1 && tok.value[0] === '-') return false;
    operands.push(tok.value);
  }
  if (!hasRecursive || operands.length === 0) return false;

  var budget = { seen: 0 };
  for (var i = 0; i < operands.length; i++) {
    var resolved = resolveSafeRelativeProjectPath(operands[i], dirs);
    if (!resolved || containsGitRepo(resolved, budget)) return false;
  }
  return true;
}

function isAskEligibleReset(tokens) {
  var hasHard = false;
  var resetPos = [];
  for (var r = 2; r < tokens.length; r++) {
    var rt = tokens[r];
    if (!rt.quoted && rt.value === '--hard') { hasHard = true; continue; }
    if (!rt.quoted && (rt.value === '-q' || rt.value === '--quiet')) continue;
    if (!rt.value || /\s/.test(rt.value) || /^[-=~]/.test(rt.value)) return false;
    resetPos.push(rt.value);
  }
  return hasHard && resetPos.length <= 1;
}

function isAskEligibleClean(tokens, dirs, env) {
  var forceCount = 0;
  for (var c = 2; c < tokens.length; c++) {
    var ct = tokens[c];
    if (ct.quoted || !ct.value || ct.value[0] !== '-' || ct.value === '--') return false;
    if (ct.value === '--force') { forceCount++; continue; }
    if (ct.value === '--dry-run' || ct.value === '--quiet') continue;
    if (/^-[fdnq]+$/.test(ct.value)) {
      for (var ch = 1; ch < ct.value.length; ch++) if (ct.value[ch] === 'f') forceCount++;
      continue;
    }
    return false;
  }
  return forceCount === 1 && isRepoAndProjectTop(dirs, env);
}

function isAskEligibleCommand(cmd, projectRoot, payloadCwd, env) {
  var tokens = tokenizePlainCommand(cmd);
  if (!tokens || tokens[0].quoted) return false;
  var dirs = resolveValidatedDirs(projectRoot, payloadCwd);
  if (!dirs) return false;

  var name = tokens[0].value;
  if (name === 'rm') return isAskEligibleRm(tokens, dirs);
  if (name === 'git') {
    if (tokens.length < 3 || tokens[1].quoted) return false;
    var sub = tokens[1].value;
    if (sub === 'reset') return isAskEligibleReset(tokens);
    if (sub === 'clean') return isAskEligibleClean(tokens, dirs, env);
    if (sub === 'push') return classifyPlainGitPush(tokens) === 'ask';
  }
  return false;
}

function classifyBuiltInHit(command, targets, patterns, gitPushForcePattern, opts) {
  var safeLease = isSafeLeaseForcePush(command);
  var remainingMatch = null;
  for (var t = 0; t < targets.length && !remainingMatch; t++) {
    var text = targets[t];
    for (var i = 0; i < patterns.length; i++) {
      var pattern = patterns[i];
      pattern.lastIndex = 0;
      var match = pattern.exec(text);
      if (!match) continue;
      if (pattern === gitPushForcePattern && safeLease) continue;
      remainingMatch = match[0];
      break;
    }
  }
  if (!remainingMatch) return null;
  var projectRoot = (opts && opts.projectRoot) || '';
  var payloadCwd = (opts && typeof opts.cwd === 'string') ? opts.cwd : '';
  var action = isAskEligibleCommand(command, projectRoot, payloadCwd, opts && opts.env) ? 'ask' : 'deny';
  return { action: action, matched: remainingMatch };
}

module.exports = {
  isInteractiveClaudeSession,
  isSafeLeaseForcePush,
  isAskEligibleCommand,
  classifyBuiltInHit,
  classifyPlainGitPush,
  tokenizePlainCommand,
  containsGitRepo,
  isRepoAndProjectTop,
};
