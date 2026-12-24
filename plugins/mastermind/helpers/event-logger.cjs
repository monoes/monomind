#!/usr/bin/env node
/**
 * Universal Event Logger
 * Captures 100% of Claude Code hook events.
 * Writes to .git/monomind/events/ (branch-agnostic, shared across worktrees).
 * Falls back to .monomind/events/ when git is unavailable.
 * Runs as a fast, non-blocking hook — append-only, no processing.
 */

'use strict';

const { isSetupProject, monomindDir } = require('./utils/setup-dir.cjs');
const fs   = require('fs');
const path = require('path');

const CWD       = process.env.CLAUDE_PROJECT_DIR || process.cwd();
const eventType = process.argv[2] || 'unknown';

// Test-only positive-integer env override; production keeps the exact default.
function envMs(name, fallback, max) {
  const n = Number(process.env[name]);
  return Number.isInteger(n) && n > 0 ? Math.min(n, max) : fallback;
}

// Safety exit — never hang
const safety = setTimeout(() => process.exit(0), envMs('MONOMIND_EVENT_LOGGER_SAFETY_MS', 2000, 20000));
safety.unref();

const MAX_STDIN = 1024 * 1024; // 1 MiB

// Logged payload fields are redacted and capped: the logs are kept for 14 days
// and the pre-tool entry is written even when a gate blocks the tool call.
let redactHead = null;
try { redactHead = require('./redact-secrets.cjs').redactHead; } catch {}
const MAX_FIELD_CHARS = 2048;
// Written content; the pre-tool entry already holds it (redacted, capped).
const POST_TOOL_DROP = ['content', 'new_string', 'old_string', 'edits'];

function sanitizeString(s) {
  const clean = redactHead ? redactHead(s) : '[omitted]';
  return s.length > MAX_FIELD_CHARS
    ? clean.slice(0, MAX_FIELD_CHARS) + `…[truncated, ${s.length} chars]`
    : clean;
}

function sanitize(value, depth) {
  if (typeof value === 'string') return sanitizeString(value);
  if (value === null || typeof value !== 'object') return value;
  if (depth > 6) return '[omitted]';
  if (Array.isArray(value)) return value.map(v => sanitize(v, depth + 1));
  const out = {};
  for (const k of Object.keys(value)) out[k] = sanitize(value[k], depth + 1);
  return out;
}

function sanitizeToolInput(toolInput, eventType) {
  if (!toolInput || typeof toolInput !== 'object' || Array.isArray(toolInput)) {
    return sanitize(toolInput, 0);
  }
  const kept = { ...toolInput };
  if (eventType === 'post-tool') POST_TOOL_DROP.forEach(k => delete kept[k]);
  return sanitize(kept, 0);
}

// P3-16: mirrors hook-handler.cjs's readStdin — byte-counted, discard-whole-
// payload-on-overflow. The old version did `if (data.length < MAX_STDIN)
// data += c`, which silently DROPPED characters once the cap was hit instead
// of aborting the read, so an oversized payload produced truncated, invalid
// JSON that then failed JSON.parse downstream with the whole event (and its
// toolName/sessionId attribution) discarded anyway — just with extra steps
// and no signal as to why. Discarding the entire payload up front (with a
// logged, flagged event) is equivalent in outcome but honest about it.
function readStdin() {
  if (process.stdin.isTTY) return Promise.resolve('');
  return new Promise((resolve) => {
    let data = '';
    let byteCount = 0;
    let truncated = false;
    const t = setTimeout(() => { process.stdin.pause(); resolve({ data, truncated }); }, 800);
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', c => {
      if (truncated) return;
      byteCount += Buffer.byteLength(c, 'utf8');
      if (byteCount > MAX_STDIN) {
        truncated = true;
        process.stdin.pause();
        clearTimeout(t);
        resolve({ data: '', truncated: true }); // discard oversized input, same as hook-handler.cjs
        return;
      }
      data += c;
    });
    process.stdin.on('end', () => { clearTimeout(t); resolve({ data, truncated }); });
    process.stdin.on('error', () => { clearTimeout(t); resolve({ data, truncated }); });
    process.stdin.resume();
  });
}

// One wait for all of a run's forwards together; with the stdin wait it stays
// inside the hook's 2 s.
const FORWARD_WAIT_MS = envMs('MONOMIND_EVENT_LOGGER_FORWARD_MS', 500, 15000);
let dashboard = null;
const forwards = [];

/** Queue `entry` for the project's dashboard. It is sent only to a server that
 *  proved itself (utils/dashboard-link.cjs); otherwise it is only logged. */
function forwardToDashboard(entry) {
  try {
    const ctrlPath = path.join(monomindDir(CWD), 'control.json');
    if (!fs.existsSync(ctrlPath)) return;
    const MAX_CTRL = 64 * 1024; // 64 KiB
    try { if (fs.statSync(ctrlPath).size > MAX_CTRL) return; } catch { return; }
    const ctrl = JSON.parse(fs.readFileSync(ctrlPath, 'utf8'));
    const rawPort = Number(ctrl.port);
    const port = (Number.isInteger(rawPort) && rawPort >= 1024 && rawPort <= 65535) ? rawPort : 4242;
    const body = JSON.stringify({ ...entry, hookCaptured: true });
    if (!dashboard) {
      // Required here, so a missing util costs the forward and not the event log.
      const { dashboardPoster } = require('./utils/dashboard-link.cjs');
      dashboard = {
        poster: dashboardPoster([monomindDir(CWD)], `http://127.0.0.1:${port}`),
        signal: AbortSignal.timeout(FORWARD_WAIT_MS),
      };
    }
    forwards.push(
      dashboard.poster.post('/api/mastermind/event', body, { signal: dashboard.signal }),
    );
  } catch {}
}

async function main() {
  const stdinResult = await readStdin();
  const raw = stdinResult.data;
  const stdinTruncated = stdinResult.truncated;
  if (stdinTruncated) {
    // Oversized payload was discarded whole (see readStdin) — log it so the
    // drop is visible instead of silently vanishing as a JSON.parse failure.
    console.error('[event-logger] stdin payload exceeded ' + MAX_STDIN + ' bytes; discarded (event=' + eventType + ')');
  }
  let payload = {};
  try { payload = JSON.parse(raw); } catch {}

  const MAX_SESSION_ID = 128;
  const rawSessionId = process.env.CLAUDE_SESSION_ID
    || payload.session_id
    || payload.sessionId
    || 'unknown';
  const sessionId = String(rawSessionId).slice(0, MAX_SESSION_ID).replace(/[^a-zA-Z0-9_\-]/g, '_');

  const toolInput = payload.toolInput || payload.tool_input || undefined;
  const entry = {
    hookType: eventType,
    ts: Date.now(),
    sessionId,
    toolName: payload.toolName || payload.tool_name || undefined,
    toolInput: toolInput === undefined ? undefined : sanitizeToolInput(toolInput, eventType),
    toolResult: sanitize(payload.toolResult || payload.tool_result || undefined, 0),
    message: sanitize(payload.message || payload.notification || payload.prompt || undefined, 0),
    raw: (raw.length < 4096) ? sanitize(payload, 0) : undefined,
    truncated: stdinTruncated || undefined,
  };

  // Remove undefined keys
  Object.keys(entry).forEach(k => entry[k] === undefined && delete entry[k]);

  // Resolve the git-safe monomind root (mirrors _getGitMonomindDir in server.mjs)
  function getMonoDir(workDir) {
    if (isSetupProject(workDir)) return monomindDir(workDir);
    try {
      const gitEntry = path.join(workDir, '.git');
      const st = fs.statSync(gitEntry);
      if (st.isDirectory()) return path.join(gitEntry, 'monomind');
      if (st.isFile()) {
        const m = fs.readFileSync(gitEntry, 'utf8').match(/^gitdir:\s*(.+)/m);
        if (m) {
          const worktreeDir = path.resolve(workDir, m[1].trim());
          return path.join(path.dirname(path.dirname(worktreeDir)), 'monomind');
        }
      }
    } catch {}
    return monomindDir(workDir);
  }
  const monoDir = getMonoDir(CWD);

  // Write to daily all-events log
  const eventsDir = path.join(monoDir, 'events');
  const today = new Date().toISOString().slice(0, 10);
  const allLog = path.join(eventsDir, `${today}-all-events.jsonl`);

  try {
    fs.mkdirSync(eventsDir, { recursive: true });
    fs.appendFileSync(allLog, JSON.stringify(entry) + '\n');
  } catch {}

  // Rotation — event logs (daily + per-session) accumulate forever with no
  // cleanup otherwise. Cheap: single readdir + stat pass, only on session-start
  // (once per session, not per-event) so normal hook latency is unaffected.
  if (eventType === 'session-start') {
    rotateEventLogs(eventsDir);
  }

  // Write to per-session log
  if (sessionId !== 'unknown') {
    try {
      const sessionLog = path.join(eventsDir, `session-${sessionId}.jsonl`);
      fs.appendFileSync(sessionLog, JSON.stringify(entry) + '\n');
    } catch {}
  }

  // Solution 5: cross-reference Claude session ID into the active mastermind session.
  // When a new Claude session starts, record its UUID in current.json so future
  // lookups can join mastermind session state with the Claude conversation transcript.
  if (eventType === 'session-start' && sessionId !== 'unknown') {
    try {
      const sessionsDir = path.join(monoDir, 'sessions');
      const currentFile = path.join(sessionsDir, 'current.json');
      if (fs.existsSync(currentFile)) {
        const cur = JSON.parse(fs.readFileSync(currentFile, 'utf8'));
        const claudeSessions = Array.isArray(cur.claude_sessions) ? cur.claude_sessions : [];
        if (!claudeSessions.includes(sessionId)) {
          claudeSessions.push(sessionId);
          const updated = { ...cur, claude_sessions: claudeSessions };
          const tmp = `${currentFile}.${process.pid}.tmp`;
          try {
            fs.writeFileSync(tmp, JSON.stringify(updated, null, 2), 'utf8');
            fs.renameSync(tmp, currentFile);
          } catch (e) {
            try { fs.unlinkSync(tmp); } catch {}
            throw e;
          }
        }
      }
    } catch {}
  }

  // Forward notifications and subagent events to dashboard for live visibility.
  // A prompt goes only when the user opted in: it is logged here either way.
  const forwardTypes = ['notification', 'subagent-start', 'subagent-stop'];
  if (process.env.MONOMIND_FORWARD_PROMPTS === 'true') forwardTypes.push('user-prompt');
  if (forwardTypes.includes(eventType)) {
    forwardToDashboard(entry);
  }

  // Detect route changes and worker metric updates by mtime and forward them too.
  // These aren't Claude Code hook events — they're file writes from route-handler.cjs
  // and the @monoes/hooks workers respectively — so we poll cheaply on every hook invocation.
  forwardFileChanges(monoDir, CWD);
  // Exiting at once would drop the forwards before they are sent.
  await Promise.all(forwards);

  clearTimeout(safety);
  process.exit(0);
}

function forwardFileChanges(monoDir, workDir) {
  try {
    const cachePath = path.join(monoDir, 'dashboard-watch-cache.json');
    let cache = {};
    try { cache = JSON.parse(fs.readFileSync(cachePath, 'utf8')); } catch {}
    let changed = false;

    // Route changes (.monomind/last-route.json, written every prompt by route-handler.cjs)
    const routePath = path.join(monomindDir(workDir), 'last-route.json');
    try {
      const routeMtime = fs.statSync(routePath).mtimeMs;
      if (routeMtime !== cache.routeMtime) {
        cache.routeMtime = routeMtime;
        changed = true;
        let route = null;
        try { route = JSON.parse(fs.readFileSync(routePath, 'utf8')); } catch {}
        forwardToDashboard({ hookType: 'route-change', ts: Date.now(), route });
      }
    } catch {}

    // Worker-complete: newest mtime among .monomind/metrics/*.json (written by @monoes/hooks workers)
    const metricsDir = path.join(monomindDir(workDir), 'metrics');
    try {
      const files = fs.readdirSync(metricsDir).filter(f => f.endsWith('.json') && !f.startsWith('.'));
      let latestFile = null;
      let latestMtime = cache.metricsMtime || 0;
      for (const f of files) {
        const mtime = fs.statSync(path.join(metricsDir, f)).mtimeMs;
        if (mtime > latestMtime) { latestMtime = mtime; latestFile = f; }
      }
      if (latestFile) {
        cache.metricsMtime = latestMtime;
        changed = true;
        forwardToDashboard({ hookType: 'daemon-complete', ts: Date.now(), metric: latestFile.replace(/\.json$/, '') });
      }
    } catch {}

    if (changed) fs.writeFileSync(cachePath, JSON.stringify(cache));
  } catch {}
}

// Delete any daily or per-session event log whose mtime is older than
// maxAgeMs (default 14 days). Single readdir + stat pass — no recursion.
function rotateEventLogs(eventsDir, maxAgeMs) {
  maxAgeMs = maxAgeMs || 14 * 24 * 60 * 60 * 1000;
  try {
    const cutoff = Date.now() - maxAgeMs;
    const entries = fs.readdirSync(eventsDir).filter(f => !f.startsWith('._'));
    for (const f of entries) {
      if (!f.endsWith('.jsonl')) continue;
      const full = path.join(eventsDir, f);
      try {
        if (fs.statSync(full).mtimeMs < cutoff) fs.unlinkSync(full);
      } catch {}
    }
  } catch {}
}

module.exports = { rotateEventLogs };

if (require.main === module) {
  main().catch(() => process.exit(0));
}
