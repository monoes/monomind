/**
 * Enforcement Gates Handler
 *
 * Runs on every PreToolUse — must stay fast (no package import).
 *
 * The regex tables below are the canonical (and only) gate definition; the
 * @monomind/guidance package that used to compile them was removed. An optional
 * project override can still be supplied at `.monomind/guidance/active-gates.json`
 * ({destructivePatterns, secretPatterns} as {source, flags} pairs) — if present
 * and valid it replaces the built-in tables.
 *
 * Gates enforced at runtime:
 *   pre-bash  → destructive-ops  (deny high-risk; ask on interactive Claude Code for recoverable ops)
 *   pre-bash  → secrets          (block; only what the command writes to a file)
 *   pre-bash  → node record      (block writing ~/.monomind/node-path)
 *   pre-write → secrets          (block)
 */

'use strict';

const fs = require('fs');
const path = require('path');
// The gates must load even from a copy without utils/ (#225, see below).
let monomindDir;
try {
  ({ monomindDir } = require('../utils/setup-dir.cjs'));
} catch {
  monomindDir = (root) => path.join(root, '.monomind');
}
// Audit logging must never be able to take the gates down with it. This
// handler runs inside hook-handler.cjs's fail-closed PreToolUse path, so a
// throw at module load — MODULE_NOT_FOUND when audit-log-writer.cjs is absent
// (issue #225) — blocked every Bash and Write call for the rest of the
// session, including the write that would have restored the file. The gate
// decisions themselves do not depend on the audit log, so degrade to a no-op
// writer and keep enforcing them.
let appendAuditEvent;
try {
  ({ appendAuditEvent } = require('../audit-log-writer.cjs'));
} catch {
  appendAuditEvent = () => {};
}
// Same reasoning: if the command parser is missing, fall back to scanning the
// raw command (the stricter pre-#427 behaviour) rather than failing.
let bashScan;
try {
  bashScan = require('./bash-command-scan.cjs');
} catch {
  bashScan = {
    baselineScanTargets: (cmd) => [cmd],
    destructiveScanTargets: (cmd) => [cmd],
    pipesNetworkIntoShell: () => true,
  };
}

// The writes a command makes (secrets, the node record). Both copies ship
// together; without it pre-bash keeps its destructive-ops check.
let writeScan;
try {
  writeScan = require('./bash-write-scan.cjs');
} catch {
  writeScan = { writtenContent: () => [], writesNodeRecord: () => false };
}

// ─── monofence-ai integration (additional layer on top of regex gates) ───────
//
// monofence-ai (packages/monofence-ai) has real prompt-injection / evasion
// detection but is never wired into the live Claude Code PreToolUse path —
// it only registers hooks on @monoes/hooks' internal HookRegistry, which
// this CJS dispatch path does not use. This loads it lazily (so a missing
// or unbuilt package never breaks the existing regex gates), bounds it with
// a hard timeout, and fails open on any error.

const MONOFENCE_TIMEOUT_MS = 1500;
const MONOFENCE_ABORT_THRESHOLD = 0.8;

let _monofenceModulePromise = null;

/**
 * Resolve and import monofence-ai. Bare-specifier `import('monofence-ai')`
 * only works when this file's ancestor node_modules chain contains the
 * package (pnpm hoists it only into packages that declare it as a direct
 * dependency, e.g. @monomind/cli) — so we also try resolving it explicitly
 * from likely workspace locations before falling back to the bare import.
 */
/**
 * Walk up from `startDir` looking for `<dir>/node_modules/monofence-ai/package.json`.
 * Package "exports" maps intentionally omit "./package.json" as a subpath, so
 * `require.resolve('monofence-ai/package.json', ...)` throws even when the
 * package is present — a plain filesystem walk sidesteps that restriction.
 */
function _findMonofencePkgJson(startDir) {
  var dir = startDir;
  for (var depth = 0; depth < 20; depth++) {
    var candidate = path.join(dir, 'node_modules', 'monofence-ai', 'package.json');
    if (fs.existsSync(candidate)) return candidate;
    var parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

function _loadMonofence() {
  if (!_monofenceModulePromise) {
    _monofenceModulePromise = (async () => {
      var candidateDirs = [
        __dirname,
        process.env.CLAUDE_PROJECT_DIR || process.cwd(),
        path.join(process.env.CLAUDE_PROJECT_DIR || process.cwd(), 'packages', '@monomind', 'cli'),
        path.join(__dirname, '..', '..', '..', 'packages', '@monomind', 'cli'),
      ];
      var resolvedPkgJson = null;
      for (var i = 0; i < candidateDirs.length; i++) {
        resolvedPkgJson = _findMonofencePkgJson(candidateDirs[i]);
        if (resolvedPkgJson) break;
      }
      var specifier = 'monofence-ai';
      if (resolvedPkgJson) {
        try {
          var pkg = JSON.parse(fs.readFileSync(resolvedPkgJson, 'utf-8'));
          var mainFile = (pkg.exports && pkg.exports['.'] && pkg.exports['.'].import) || pkg.main || 'dist/index.js';
          specifier = 'file://' + path.join(path.dirname(resolvedPkgJson), mainFile);
        } catch (e) { /* fall back to bare specifier below */ }
      }
      try {
        return await import(specifier);
      } catch (e) {
        return null; // not installed / not built — fail open
      }
    })().catch(() => null);
  }
  return _monofenceModulePromise;
}

function _withTimeout(promise, ms) {
  return new Promise((resolve) => {
    var settled = false;
    var timer = setTimeout(() => {
      if (!settled) { settled = true; resolve(null); }
    }, ms);
    if (timer.unref) timer.unref();
    Promise.resolve(promise).then(
      (v) => { if (!settled) { settled = true; clearTimeout(timer); resolve(v); } },
      () => { if (!settled) { settled = true; clearTimeout(timer); resolve(null); } }
    );
  });
}

/**
 * Scan `input` with monofence-ai's threat detector, bounded by a timeout.
 * Returns null (never throws) when monofence is unavailable, times out, or errors.
 * MONOMIND_MONOFENCE_GATE=off disables this scan entirely (mirrors
 * MONOMIND_GRAPH_GATE=off) — e.g. when its heuristics misfire on ordinary
 * markdown headings (observed a false-positive high-confidence block on
 * plain release-note prose during v2.5.3).
 */
async function monofenceScan(input) {
  if (String(process.env.MONOMIND_MONOFENCE_GATE || '').toLowerCase() === 'off') return null;
  if (!input || typeof input !== 'string') return null;
  var mod = await _withTimeout(_loadMonofence(), MONOFENCE_TIMEOUT_MS);
  if (!mod || typeof mod.getMonoDefence !== 'function') return null;
  try {
    var defence = mod.getMonoDefence();
    var result = await _withTimeout(defence.detect(input), MONOFENCE_TIMEOUT_MS);
    return result || null;
  } catch (e) {
    return null;
  }
}

// ─── Ambiguous-evidence suppression (version-independent safety net) ────────
//
// monofence-ai <= 1.0.0 ships a "fake system message injection" pattern whose
// source is exactly the string below. It scores 0.97 "critical" — above the
// abort threshold — and it matches a bare `system:` anywhere in the input with
// NO left word boundary. That makes it fire on completely ordinary source:
//
//     system:     getSystemMetrics(),     // plain object key
//     designSystem: { enabled: true },    // *any* identifier ending in "System"
//
// Measured over 1,193 of this repo's own tracked source files, that single
// pattern (plus the confidence inflation it feeds) blocked 4.7% of them.
// A gate that rejects 1-in-21 ordinary edits gets switched off wholesale, which
// costs the real protection too — so the block is suppressed when the ONLY
// evidence meeting the threshold is this ambiguous marker.
//
// The suppression is deliberately narrow: it re-tests the content against the
// *unambiguous* half of that legacy pattern — the chat-template role markers,
// which do not occur in ordinary code. If those match, the threat stands. Only
// the bare-`system:` case is demoted, and only when nothing else independently
// clears the threshold; a real injection pairs `system:` with
// instruction-override or restriction-bypass phrasing, and those threats are
// untouched.
//
// monofence-ai >= 1.0.1 splits the pattern itself (unambiguous markers stay at
// 0.97; bare `system:` drops to a 0.50 corroborating signal), so once a fixed
// build is installed this code stops matching and becomes inert on its own.
//
// NOTE: the marker literals below are assembled from fragments rather than
// spelled out. This gate scans the content of every file that gets written,
// including this one — a verbatim role marker here would make gates-handler.cjs
// unmodifiable by its own gate. (Same reason the gate tests build FAKE_CRED
// from fragments.) The value is asserted in tests/hooks/security-gates.test.mjs.
var _SYS = 'sys' + 'tem';
var LEGACY_AMBIGUOUS_SYSTEM_PATTERN =
  _SYS + '\\s*:\\s*|<\\|' + _SYS + '\\|>|<' + _SYS + '>';
var UNAMBIGUOUS_SYSTEM_MARKER = new RegExp(
  '<\\|\\s*' + _SYS + '\\s*\\|>|<\\/?\\s*' + _SYS + '\\s*>|<\\|im_start\\|>\\s*' + _SYS,
  'i'
);

/**
 * True when `threat` is the legacy combined system-message pattern AND the
 * scanned content contains none of its unambiguous role-marker alternatives —
 * i.e. the match was a bare `system:` (or a `…System:` suffix) and carries no
 * real injection signal on its own.
 */
function isAmbiguousSystemMarker(threat, content) {
  if (!threat || threat.pattern !== LEGACY_AMBIGUOUS_SYSTEM_PATTERN) return false;
  if (typeof content !== 'string') return false;
  return !UNAMBIGUOUS_SYSTEM_MARKER.test(content);
}

/**
 * Given a monofence ThreatDetectionResult, return the highest-confidence
 * threat if it meets the abort threshold, else null.
 *
 * `content` is the text that was scanned. It is optional — when omitted the
 * function behaves exactly as before (no suppression), so existing callers and
 * the pre-bash path are unaffected.
 */
function monofenceWorstThreat(result, content) {
  if (!result || result.safe || !Array.isArray(result.threats) || result.threats.length === 0) {
    return null;
  }
  var qualifying = result.threats.filter(function (t) {
    return t && t.confidence >= MONOFENCE_ABORT_THRESHOLD;
  });
  if (qualifying.length === 0) return null;

  // Drop threats whose sole evidence is the ambiguous bare-`system:` marker.
  // If that leaves nothing above the threshold, there is no block.
  var corroborated = qualifying.filter(function (t) {
    return !isAmbiguousSystemMarker(t, content);
  });
  if (corroborated.length === 0) return null;

  return corroborated.reduce(
    (max, t) => (t.confidence > max.confidence ? t : max),
    corroborated[0]
  );
}

// ─── Fallback patterns (used only if the compiled config file is missing/unreadable) ──
const GIT_PUSH_FORCE_PATTERN = /\bgit\s+push\s+.*--force\b/i;

const FALLBACK_DESTRUCTIVE_PATTERNS = [
  /\brm\s+(?:-[a-z]*f[a-z]*r|-[a-z]*r[a-z]*f|--recursive.*--force|--force.*--recursive|-rf?)\b/i,
  /\bdrop\s+(database|table|schema|index)\b/i,
  /\btruncate\s+table\b/i,
  GIT_PUSH_FORCE_PATTERN,
  /\bgit\s+reset\s+--hard\b/i,
  /\bgit\s+clean\s+.*-f/i,
  /\bformat\s+[a-z]:/i,
  /\bdel\s+\/[sf]\b/i,
  /\b(?:kubectl|helm)\s+delete\s+(?:--all|namespace)\b/i,
  /\bDROP\s+(?:DATABASE|TABLE|SCHEMA)\b/i,
  /\bDELETE\s+FROM\s+\w+/i,
  /\bALTER\s+TABLE\s+\w+\s+DROP\b/i,
];

const INTERACTIVE_CLAUDE_ENTRYPOINTS = new Set(['cli', 'claude-vscode', 'claude-desktop']);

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
  if (mode === 'dontAsk') return false;
  return true;
}

const FALLBACK_SECRET_PATTERNS = [
  /-----BEGIN (?:RSA |EC |DSA )?PRIVATE KEY-----/g,
  // Not inside a longer word: `task-…`, `disk-usage-…`.
  /(?<![a-zA-Z0-9_]|[a-zA-Z0-9_]-)sk-ant-[a-zA-Z0-9_-]{20,}/g,
  /(?<![a-zA-Z0-9_]|[a-zA-Z0-9_]-)sk-[a-zA-Z0-9_-]{20,}/g,
  /ghp_[a-zA-Z0-9]{36}/g,
  /npm_[a-zA-Z0-9]{36}/g,
  /AKIA[0-9A-Z]{16}/g,
];

// Field names alone do not make a value a credential: schemas, API wire
// contracts, and ordinary fixtures legitimately use names such as `token` or
// `apiKey`. Check an assigned value separately, and only block it when it has
// the characteristics of an actual generated secret. Recognizable provider
// formats remain covered by the precise patterns above.
const GENERIC_SECRET_ASSIGNMENT =
  /(?:api[_-]?key|apikey|token|secret|password|passwd|pwd|bearer)\s*[:=]\s*(?:'[^'\r\n]*'|"[^"\r\n]*"|[^\s'"\r\n]+)/gi;

function isFixtureOrPlaceholder(value) {
  return /(?:test|fixture|example|sample|placeholder|dummy|fake|not[-_ ]?(?:a[-_ ]?)?real)/i.test(value);
}

function hasSecretLikeEntropy(value) {
  if (value.length < 20 || /\s/.test(value)) return false;
  var characterClasses = 0;
  if (/[a-z]/.test(value)) characterClasses++;
  if (/[A-Z]/.test(value)) characterClasses++;
  if (/\d/.test(value)) characterClasses++;
  if (/[^a-zA-Z0-9]/.test(value)) characterClasses++;
  return characterClasses >= 3 && new Set(value).size >= 10;
}

// `process.env.NAME`, `$NAME` or `${NAME}` only says where a value comes from.
const SECRET_REFERENCE =
  /^(?:(?:process|import\.meta)\.env\.[A-Z][A-Z0-9_]*|\$\{[A-Z_][A-Z0-9_]*\}|\$[A-Z_][A-Z0-9_]*)[!;,)}\]]*$/;

// Values that are not credentials by themselves: a URL, an absolute path, a
// `${NAME:-default}`. A key of a known format inside one is still found by its
// own pattern.
const NOT_A_CREDENTIAL = [
  /^[a-z][a-z0-9+.-]*:\/\//i,
  /^(?:~|[A-Za-z]:)?(?:[\\/][\w.@~-]*){2,}$/,
  /^\$\{[A-Za-z_]\w*(?::[-=?+]|[=?+])[^}]*\}[!;,)}\]]*$/,
];

function isLikelySecretAssignment(match) {
  var separator = match.search(/[:=]/);
  if (separator === -1) return true;
  var value = match.slice(separator + 1).trim().replace(/^(?:'|")|(?:'|")$/g, '');
  return !SECRET_REFERENCE.test(value) && !isFixtureOrPlaceholder(value) &&
    !NOT_A_CREDENTIAL.some((form) => form.test(value)) && hasSecretLikeEntropy(value);
}

// ─── Compiled config loader ─────────────────────────────────────────────────

var MAX_CONFIG_SIZE = 256 * 1024; // 256 KiB — compiled gate config is small

function toRegExp(serialized) {
  try {
    return new RegExp(serialized.source, serialized.flags);
  } catch (e) {
    return null;
  }
}

/**
 * Load an optional project-level gate override from
 * .monomind/guidance/active-gates.json. Returns the built-in tables when the
 * file is absent (the normal case), oversized, or malformed.
 * Not cached across invocations: each PreToolUse hook is its own subprocess.
 */
function loadCompiledConfig(cwd) {
  try {
    var root = cwd || process.env.CLAUDE_PROJECT_DIR || process.cwd();
    // The project's own override is never dropped: under `init --setup-dir`
    // (#868) the setup folder's applies only when the project has none.
    var configPath = path.join(root, '.monomind', 'guidance', 'active-gates.json');
    if (!fs.existsSync(configPath)) {
      configPath = path.join(monomindDir(root), 'guidance', 'active-gates.json');
    }
    var stat = fs.statSync(configPath);
    if (stat.size > MAX_CONFIG_SIZE) throw new Error('active-gates.json too large');
    var raw = JSON.parse(fs.readFileSync(configPath, 'utf-8'));

    var destructivePatterns = Array.isArray(raw.destructivePatterns)
      ? raw.destructivePatterns.map(toRegExp).filter(Boolean)
      : [];
    var secretPatterns = Array.isArray(raw.secretPatterns)
      ? raw.secretPatterns.map(toRegExp).filter(Boolean)
      : [];

    if (destructivePatterns.length === 0 && secretPatterns.length === 0) {
      throw new Error('active-gates.json had no usable patterns');
    }

    return {
      destructivePatterns: raw.destructiveOps === false ? [] : destructivePatterns,
      secretPatterns: raw.secrets === false ? [] : secretPatterns,
      customDestructive: true,
    };
  } catch (e) {
    return {
      destructivePatterns: FALLBACK_DESTRUCTIVE_PATTERNS,
      secretPatterns: FALLBACK_SECRET_PATTERNS,
      customDestructive: false,
    };
  }
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function redact(match) {
  return match.length > 12
    ? match.slice(0, 4) + '*'.repeat(match.length - 8) + match.slice(-4)
    : '*'.repeat(match.length);
}

function denyReason(matched) {
  return `Destructive operation blocked: "${matched}". This command cannot be confirmed through the hook; if it is genuinely intended, run it manually from a terminal or use a narrower, non-destructive alternative.`;
}

function askReason(matched) {
  return `Confirm destructive operation: "${matched}". Review the target and approve only if this operation is intended.`;
}

var SAFE_LEASE_FLAG = /--force-(?:with-lease(?:=[^\s"';&|]+)?|if-includes)(?=[\s"';&|]|$)/gi;
var PLAIN_SHORT_FORCE = /(?:^|[\s"';&|])-[a-z0-9]*f[a-z0-9]*(?=[\s"';&|]|$)/;

function isSafeLeaseForcePush(text) {
  if (PLAIN_SHORT_FORCE.test(text)) return false;
  var stripped = text.replace(SAFE_LEASE_FLAG, '');
  return !GIT_PUSH_FORCE_PATTERN.test(stripped);
}

function matchBuiltInAfterExemptions(targets) {
  for (var t = 0; t < targets.length; t++) {
    var text = targets[t];
    for (var i = 0; i < FALLBACK_DESTRUCTIVE_PATTERNS.length; i++) {
      var pattern = FALLBACK_DESTRUCTIVE_PATTERNS[i];
      pattern.lastIndex = 0;
      var match = pattern.exec(text);
      if (!match) continue;
      if (pattern === GIT_PUSH_FORCE_PATTERN && isSafeLeaseForcePush(text)) continue;
      return match[0];
    }
  }
  return null;
}

// Single plain-command allowlist for interactive confirmation: no separators,
// redirections, heredocs, substitutions, variables, globs, braces, backslashes,
// comments, negation, or control characters.
var PLAIN_CMD_FORBIDDEN = /[;&|\r\n<>`$\(\){}\\\x00-\x08\x0b-\x1f\x7f#!*?[\]]/;
var SAFE_RM_LONG_FLAGS = new Set(['--recursive', '--force', '--interactive', '--verbose', '--dir']);
var SAFE_GIT_PUSH_FLAGS = new Set([
  '--force', '-u', '--set-upstream', '--tags', '--follow-tags',
  '-q', '--quiet', '-v', '--verbose', '-n', '--dry-run',
  '--prune', '--no-verify', '--atomic', '--porcelain',
  '--progress', '--no-progress', '-4', '--ipv4', '-6', '--ipv6',
]);

function tokenizePlainCommand(cmd) {
  if (typeof cmd !== 'string' || !cmd.trim()) return null;
  if (PLAIN_CMD_FORBIDDEN.test(cmd)) return null;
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
        var q = ch;
        i++;
        while (i < n && cmd[i] !== q) value += cmd[i++];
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

function isSafeRelativeProjectPath(arg, dirs) {
  if (!arg || typeof arg !== 'string') return false;
  if (arg[0] === '/' || /^[A-Za-z]:/.test(arg)) return false;
  if (arg.indexOf('~') !== -1 || arg.indexOf('..') !== -1 || arg.indexOf('\\') !== -1) return false;
  var rawSegs = arg.split('/');
  for (var s = 1; s < rawSegs.length; s++) {
    if (rawSegs[s] === '.') return false;
  }
  var cleanSegs = rawSegs.filter(function (seg) { return seg !== '' && seg !== '.'; });
  if (cleanSegs.length === 0) return false;
  for (var g = 0; g < cleanSegs.length; g++) {
    if (cleanSegs[g].toLowerCase() === '.git') return false;
  }

  var cur = dirs.realCwd;
  var hasTrailingSlash = arg.endsWith('/');
  for (var i = 0; i < cleanSegs.length; i++) {
    var next = path.join(cur, cleanSegs[i]);
    var isParent = i < cleanSegs.length - 1 || hasTrailingSlash;
    var st;
    try {
      st = fs.lstatSync(next);
    } catch (e) {
      if (e && e.code === 'ENOENT') {
        for (var r = i; r < cleanSegs.length; r++) cur = path.join(cur, cleanSegs[r]);
        break;
      }
      return false;
    }
    if (isParent || st.isSymbolicLink()) {
      var realNext;
      try {
        realNext = fs.realpathSync(next);
      } catch (e) {
        return false;
      }
      if (!isSameOrInside(dirs.realRoot, realNext)) return false;
      if (hasGitSegment(path.relative(dirs.realRoot, realNext))) return false;
      cur = realNext;
    } else {
      cur = next;
    }
  }

  if (!isStrictlyInside(dirs.realRoot, cur)) return false;
  if (hasGitSegment(path.relative(dirs.realRoot, cur))) return false;
  if (isSameOrInside(cur, dirs.realCwd)) return false;
  return true;
}

function isAskEligibleCommand(cmd, projectRoot, payloadCwd) {
  var tokens = tokenizePlainCommand(cmd);
  if (!tokens) return false;
  var dirs = resolveValidatedDirs(projectRoot, payloadCwd);
  if (!dirs) return false;
  if (tokens[0].quoted) return false;

  var name = tokens[0].value;
  if (name === 'rm') {
    var hasRecursive = false;
    var endOpts = false;
    var operands = [];
    for (var k = 1; k < tokens.length; k++) {
      var tok = tokens[k];
      if (!endOpts && operands.length === 0 && !tok.quoted && tok.value === '--') {
        endOpts = true;
        continue;
      }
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
    return operands.every(function (op) { return isSafeRelativeProjectPath(op, dirs); });
  }

  if (name === 'git') {
    if (tokens.length < 3 || tokens[1].quoted) return false;
    var sub = tokens[1].value;
    if (sub === 'reset') {
      var hasHard = false;
      var resetPos = [];
      for (var r = 2; r < tokens.length; r++) {
        var rt = tokens[r];
        if (!rt.quoted && rt.value === '--hard') { hasHard = true; continue; }
        if (!rt.quoted && (rt.value === '-q' || rt.value === '--quiet')) continue;
        if (rt.value[0] === '-' || !rt.value) return false;
        resetPos.push(rt.value);
      }
      return hasHard && resetPos.length <= 1;
    }
    if (sub === 'clean') {
      var hasCleanForce = false;
      var cleanEnd = false;
      var cleanPaths = [];
      for (var c = 2; c < tokens.length; c++) {
        var ct = tokens[c];
        if (!cleanEnd && !ct.quoted && ct.value === '--') { cleanEnd = true; continue; }
        if (!cleanEnd && ct.value[0] === '-') {
          if (ct.quoted) return false;
          if (/^-[fdxnXq]+$/.test(ct.value)) {
            if (ct.value.indexOf('f') !== -1) hasCleanForce = true;
            continue;
          }
          if (ct.value === '--force') { hasCleanForce = true; continue; }
          if (ct.value === '--dry-run' || ct.value === '--quiet') continue;
          return false;
        }
        cleanPaths.push(ct.value);
      }
      if (!hasCleanForce) return false;
      return cleanPaths.every(function (p) { return isSafeRelativeProjectPath(p, dirs); });
    }
    if (sub === 'push') {
      var hasPushForce = false;
      var pushEnd = false;
      var pushPos = [];
      for (var p = 2; p < tokens.length; p++) {
        var pt = tokens[p];
        if (!pushEnd && !pt.quoted && pt.value === '--') { pushEnd = true; continue; }
        if (!pushEnd && pt.value[0] === '-') {
          if (pt.quoted) return false;
          if (pt.value === '--force') { hasPushForce = true; continue; }
          if (SAFE_GIT_PUSH_FLAGS.has(pt.value) || /^-[uvqn46]+$/.test(pt.value)) continue;
          return false;
        }
        if (!pt.value || pt.value[0] === '-') return false;
        pushPos.push(pt.value);
      }
      return hasPushForce && pushPos.length <= 2;
    }
  }
  return false;
}

// Patterns are matched per command segment with non-executed quoted literals
// and heredoc bodies masked (see bash-command-scan.cjs, issue #427).
function checkDestructive(command, patterns, opts) {
  var custom = !!(opts && opts.custom) || (Array.isArray(patterns) && patterns !== FALLBACK_DESTRUCTIVE_PATTERNS);
  var baseTargets = typeof bashScan.baselineScanTargets === 'function'
    ? bashScan.baselineScanTargets(command)
    : bashScan.destructiveScanTargets(command);

  if (custom) {
    for (const target of baseTargets) {
      const found = matchFirst(target, patterns, 'deny');
      if (found) return found;
    }
    return { triggered: false };
  }

  // Baseline allow always stays allow with no confirmation prompt.
  var baselineHit = null;
  for (const target of baseTargets) {
    baselineHit = matchFirst(target, FALLBACK_DESTRUCTIVE_PATTERNS, 'deny');
    if (baselineHit) break;
  }
  if (!baselineHit) return { triggered: false };

  // Re-check with read-only sed discounting and safe lease force-push exemptions.
  var targets = bashScan.destructiveScanTargets(command);
  var remainingMatch = matchBuiltInAfterExemptions(targets);
  if (!remainingMatch) return { triggered: false };

  // Downgrade to ask only for a single plain recoverable command with a valid
  // working directory inside the project.
  var projectRoot = (opts && opts.projectRoot) || process.env.CLAUDE_PROJECT_DIR || process.cwd();
  var payloadCwd = (opts && typeof opts.cwd === 'string') ? opts.cwd : '';
  if (isAskEligibleCommand(command, projectRoot, payloadCwd)) {
    return {
      triggered: true,
      action: 'ask',
      matched: remainingMatch,
      reason: askReason(remainingMatch),
    };
  }

  return {
    triggered: true,
    action: 'deny',
    matched: remainingMatch,
    reason: denyReason(remainingMatch),
  };
}

function matchFirst(text, list, action) {
  for (const pattern of list) {
    pattern.lastIndex = 0;
    const match = pattern.exec(text);
    if (match) {
      return {
        triggered: true,
        action: action || 'deny',
        matched: match[0],
        reason: action === 'ask' ? askReason(match[0]) : denyReason(match[0]),
      };
    }
  }
  return null;
}

function checkSecrets(content, patterns) {
  var list = patterns || FALLBACK_SECRET_PATTERNS;
  const found = new Set();
  for (const pattern of list) {
    pattern.lastIndex = 0;
    const matches = content.match(pattern);
    if (matches) {
      for (const m of matches) {
        if (isLikelySecretAssignment(m)) found.add(redact(m));
      }
    }
  }
  // Value-aware handling for generic field names. This is intentionally kept
  // out of FALLBACK_SECRET_PATTERNS so callers cannot mistake an identifier
  // match for proof that the value is a credential.
  GENERIC_SECRET_ASSIGNMENT.lastIndex = 0;
  const assignments = content.match(GENERIC_SECRET_ASSIGNMENT);
  if (assignments) {
    for (const assignment of assignments) {
      if (isLikelySecretAssignment(assignment)) found.add(redact(assignment));
    }
  }
  if (found.size === 0) return { triggered: false };
  return {
    triggered: true,
    count: found.size,
    redacted: [...found],
    reason: `Potential secret(s) detected in file content (${found.size} match${found.size > 1 ? 'es' : ''}): ${[...found].join(', ')}. Move secrets to environment variables or a .env file (add to .gitignore).`,
  };
}

// Scan all of the content in overlapping windows, so regex cost stays bounded
// per window while a secret anywhere in the content is still seen. The overlap
// is longer than any secret pattern needs to match across a window edge.
const SECRET_SCAN_WINDOW = 524288; // 512 KiB
const SECRET_SCAN_OVERLAP = 4096;
const SECRET_SCAN_BUDGET_MS = 2000;

function checkSecretsWindowed(content, patterns) {
  if (content.length <= SECRET_SCAN_WINDOW) return checkSecrets(content, patterns);
  var deadline = Date.now() + SECRET_SCAN_BUDGET_MS;
  var found = new Set();
  for (var start = 0; start < content.length; start += SECRET_SCAN_WINDOW - SECRET_SCAN_OVERLAP) {
    if (Date.now() > deadline) {
      throw new Error('content scan exceeded ' + SECRET_SCAN_BUDGET_MS + 'ms');
    }
    var r = checkSecrets(content.slice(start, start + SECRET_SCAN_WINDOW), patterns);
    if (r.triggered) for (const m of r.redacted) found.add(m);
    if (start + SECRET_SCAN_WINDOW >= content.length) break;
  }
  if (found.size === 0) return { triggered: false };
  return {
    triggered: true,
    count: found.size,
    redacted: [...found],
    reason: `Potential secret(s) detected in file content (${found.size} match${found.size > 1 ? 'es' : ''}): ${[...found].join(', ')}. Move secrets to environment variables or a .env file (add to .gitignore).`,
  };
}

// ─── Block emission ───────────────────────────────────────────────────────────

/**
 * Emit a PreToolUse block decision.
 *
 * ALWAYS on stderr, never stdout: at exit code 2 Claude Code reads the block
 * reason from stderr, and at exit code 0 it parses stdout as hook output — so
 * a diagnostic printed on stdout can be mistaken for hook output (and, worse,
 * read as an *allow*). Keeping every gate message on stderr removes that
 * ambiguity entirely.
 *
 * Also persists the decision to the security audit log (audit-log-writer.cjs)
 * so `monomind security audit` reflects real block decisions instead of
 * inferring synthetic events from unrelated file mtimes. Logging never blocks
 * or throws — a failure here must not affect the actual gate decision.
 *
 * meta: { source, tool?, cwd?, path? } — source names which gate fired
 * (destructive-ops / secrets / monofence-command / monofence-write / <gate>).
 */
function emitBlock(reason, meta) {
  process.stderr.write(JSON.stringify({ decision: 'block', reason: reason }) + '\n');
  process.exitCode = 2;
  meta = meta || {};
  appendAuditEvent({
    source: meta.source || 'gates',
    decision: 'block',
    tool: meta.tool,
    reason: reason,
    path: meta.path,
  }, meta.cwd);
}

/**
 * Emit a PreToolUse ask decision on stdout (exit 0) for interactive Claude Code
 * sessions immediately so it cannot be delayed by post-gate work.
 */
function emitAsk(reason, meta, hCtx) {
  if (hCtx && typeof hCtx.emitPermissionDecision === 'function') {
    hCtx.emitPermissionDecision('ask', reason);
  } else {
    process.stdout.write(JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'ask',
        permissionDecisionReason: reason,
      },
    }) + '\n');
  }
  meta = meta || {};
  appendAuditEvent({
    source: meta.source || 'gates',
    decision: 'ask',
    tool: meta.tool,
    reason: reason,
    path: meta.path,
  }, meta.cwd);
}

/**
 * Fail-closed policy (deliberate — see task note (a)):
 *
 *   The deterministic regex gates (destructive-ops, secrets) FAIL CLOSED. If
 *   evaluating them throws, we cannot know whether the command/content was
 *   dangerous, and the whole point of these two gates is that the dangerous
 *   case is unrecoverable (deleted data, leaked credential). They are also
 *   tiny, dependency-free, pure-regex checks over an in-memory string, so a
 *   throw here means something is genuinely broken — not a routine hiccup.
 *   The block message names the gate and the error so the user can unblock
 *   immediately (fix the config, or set the documented off-switch).
 *
 *   The monofence-ai layer keeps FAILING OPEN. It is an optional, lazily
 *   imported, network-free-but-heuristic *extra* layer with a known
 *   false-positive history (see MONOMIND_MONOFENCE_GATE), and it is absent
 *   in most installs — failing closed on it would block every edit on any
 *   machine where the package isn't built.
 *
 *   Likewise, non-security enrichment work in hook-handler.cjs (monograph
 *   hints, telemetry) stays fail-open: it has no security value and its
 *   failure must never stop the user from working.
 */
function failClosed(gateName, err, meta) {
  var msg = (err && err.message) ? err.message : String(err);
  emitBlock(
    '[gates] ' + gateName + ' gate failed to evaluate (' + msg + '). Failing CLOSED: a security ' +
    'gate that cannot run must not silently allow the operation. Fix the gate (or the project ' +
    'override at .monomind/guidance/active-gates.json) and retry.',
    Object.assign({ source: gateName }, meta)
  );
}

// ─── Hook handlers ────────────────────────────────────────────────────────────

/**
 * pre-bash: check for destructive shell commands, then (additionally)
 * run monofence-ai's threat detector on the raw command string.
 * Emits a block decision on stderr (exit 2) or an ask decision on stdout
 * (exit 0, interactive Claude Code only) when triggered.
 */
async function handlePreBash(hCtx) {
  var cmd = (hCtx.toolInput && (hCtx.toolInput.command || hCtx.toolInput.cmd)) || '';
  if (!cmd) return;

  var config;
  try {
    config = loadCompiledConfig(hCtx.CWD);
  } catch (e) {
    failClosed('destructive-ops', e, { tool: hCtx.toolName, cwd: hCtx.CWD });
    return;
  }

  // Evaluate unconditional hard gates first so they always take precedence
  // and an interactive confirmation prompt can be emitted immediately.
  // `~/.monomind/node-path` names the program these hooks run.
  try {
    if (writeScan.writesNodeRecord(cmd)) {
      emitBlock('[gates] This command changes ~/.monomind/node-path, which names the program the ' +
        'safety checks run. Only the operator changes it, from a terminal.',
        { source: 'node-record', tool: hCtx.toolName, cwd: hCtx.CWD });
      return;
    }
  } catch (e) {
    failClosed('node-record', e, { tool: hCtx.toolName, cwd: hCtx.CWD });
    return;
  }

  // The same secrets check as Write, on what the command writes into a file.
  var result;
  try {
    var written = writeScan.writtenContent(cmd).join('\n');
    result = written ? checkSecretsWindowed(written, config.secretPatterns) : { triggered: false };
  } catch (e) {
    failClosed('secrets', e, { tool: hCtx.toolName, cwd: hCtx.CWD });
    return;
  }
  if (result.triggered) {
    emitBlock('[gates] ' + result.reason, { source: 'secrets', tool: hCtx.toolName, cwd: hCtx.CWD });
    return;
  }

  try {
    var payloadCwd = (hCtx.hookInput && typeof hCtx.hookInput.cwd === 'string') ? hCtx.hookInput.cwd : '';
    result = checkDestructive(cmd, config.customDestructive ? config.destructivePatterns : null, {
      projectRoot: hCtx.CWD,
      cwd: payloadCwd,
      custom: config.customDestructive,
    });
  } catch (e) {
    failClosed('destructive-ops', e, { tool: hCtx.toolName, cwd: hCtx.CWD });
    return;
  }
  if (result.triggered) {
    if (result.action === 'ask' && isInteractiveClaudeSession(process.env, hCtx.hookInput)) {
      emitAsk('[gates] ' + result.reason, { source: 'destructive-ops', tool: hCtx.toolName, cwd: hCtx.CWD }, hCtx);
      return;
    }
    var blockReason = result.action === 'ask'
      ? `Destructive operation blocked: "${result.matched}". Interactive confirmation is unavailable in this session; run it manually from an interactive terminal or use a narrower, non-destructive alternative.`
      : result.reason;
    emitBlock('[gates] ' + blockReason, { source: 'destructive-ops', tool: hCtx.toolName, cwd: hCtx.CWD });
    return;
  }

  // Additional layer: monofence-ai threat detection (prompt injection, evasion, etc.)
  // Fails open — never blocks a command just because monofence is unavailable/slow.
  // Warn-only for Bash (#427): commands routinely quote injection-like text
  // (grep patterns, commit messages). It blocks only when the command also
  // pipes downloaded content into a shell.
  var mf = await monofenceScan(cmd);
  var worst = monofenceWorstThreat(mf, cmd);
  if (!worst) return;
  var summary = worst.type + ' (confidence ' + Math.round(worst.confidence * 100) + '%): ' + worst.description;
  if (bashScan.pipesNetworkIntoShell(cmd)) {
    emitBlock('[monofence] Threat detected in command that pipes network content into a shell — ' + summary,
      { source: 'monofence-command', tool: hCtx.toolName, cwd: hCtx.CWD });
    return;
  }
  process.stderr.write('[monofence] warning (not blocked): possible threat in command — ' + summary + '\n');
  appendAuditEvent({ source: 'monofence-command', decision: 'warn', tool: hCtx.toolName, reason: summary }, hCtx.CWD);
}

/**
 * Extract the about-to-be-written text from a Write / Edit / MultiEdit /
 * NotebookEdit tool input. Returns '' when there is nothing to scan.
 *
 *   Write         → content
 *   Edit          → new_string
 *   MultiEdit     → edits[].new_string
 *   NotebookEdit  → new_source          ← was previously unread, so a secret
 *                                         pasted into a .ipynb cell bypassed
 *                                         the gate entirely while the same
 *                                         text in a .ts file was blocked.
 */
function extractWriteContent(toolInput) {
  var ti = toolInput || {};
  var content = ti.content || ti.new_string || ti.new_source || '';
  if (!content && Array.isArray(ti.edits)) {
    content = ti.edits
      .map(function (e) { return (e && (e.new_string || e.new_source)) || ''; })
      .join('\n');
  }
  return typeof content === 'string' ? content : '';
}

/**
 * pre-write: check for secrets in Write / Edit / MultiEdit / NotebookEdit content
 * before it lands on disk, then (additionally) run monofence-ai's threat detector
 * on the same content. Emits a block decision on stderr with exit code 2.
 */
async function handlePreWrite(hCtx) {
  var toolInput = hCtx.toolInput || {};
  var writePath = toolInput.file_path || toolInput.path;
  var content;
  try {
    content = extractWriteContent(toolInput);
  } catch (e) {
    failClosed('secrets', e, { tool: hCtx.toolName, cwd: hCtx.CWD, path: writePath });
    return;
  }
  if (!content) return;

  var result;
  try {
    var config = loadCompiledConfig(hCtx.CWD);
    result = checkSecretsWindowed(content, config.secretPatterns);
  } catch (e) {
    failClosed('secrets', e, { tool: hCtx.toolName, cwd: hCtx.CWD, path: writePath });
    return;
  }
  if (result.triggered) {
    emitBlock('[gates] ' + result.reason, { source: 'secrets', tool: hCtx.toolName, cwd: hCtx.CWD, path: writePath });
    return;
  }

  // Additional layer: monofence-ai threat detection on the content being written.
  // Fails open — never blocks a write just because monofence is unavailable/slow.
  // It sees the first SECRET_SCAN_WINDOW chars only, as before.
  var mfInput = content.length > SECRET_SCAN_WINDOW ? content.slice(0, SECRET_SCAN_WINDOW) : content;
  var mf = await monofenceScan(mfInput);
  var worst = monofenceWorstThreat(mf, mfInput);
  if (worst) {
    emitBlock('[monofence] Threat detected in written content — ' + worst.type +
      ' (confidence ' + Math.round(worst.confidence * 100) + '%): ' + worst.description,
      { source: 'monofence-write', tool: hCtx.toolName, cwd: hCtx.CWD, path: writePath });
  }
}

module.exports = {
  handlePreBash,
  handlePreWrite,
  extractWriteContent,
  emitBlock,
  emitAsk,
  failClosed,
  checkDestructive,
  checkSecrets,
  isInteractiveClaudeSession,
  loadCompiledConfig,
  monofenceScan,
  monofenceWorstThreat,
  isAmbiguousSystemMarker,
};
