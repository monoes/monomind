// packages/@monomind/cli/src/orgrt/forwarder.ts

import { spawn } from 'node:child_process';
import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeJsonFileAtomic } from '../shared/json-file.js';
import { loopbackOrigin, readDashboardToken } from '../utils/dashboard-endpoint.js';
import type { OrgBus } from './bus.js';
import {
  assessDashboard,
  type ControlRecord,
  type DashboardProbe,
  fetchIdentity,
  findProjectDashboard,
  realDashboardProbe,
} from './dashboard-health.js';
import type { BusEvent } from './types.js';

/**
 * Forwards every bus event to the running mastermind control server
 * (src/ui/server.mjs, POST /api/mastermind/event) so the existing
 * dashboard shows org activity. Best-effort: failures are dropped.
 *
 * Events are translated into the dashboard's native vocabulary
 * (org:start / org:comms / org:agent:online|offline / org:artifact /
 * org:checkpoint / org:complete) so the Orgs panel and Chat tab render
 * them; every payload carries org + runId so the server routes it to the
 * run file. Event kinds without a native rendering (tool/usage/audit) are
 * forwarded as raw org:<type> — they still land in the run file and SSE.
 *
 * companionEvents() additionally emits session:start/session:complete: the
 * dashboard's client-side Chat tab only lists a run in its session dropdown
 * once it has seen a session:start for that session id — org:start alone is
 * NOT enough (verified against src/ui/dashboard.html's _odtHandleLiveEvent,
 * which creates the _odtChatSessions entry solely on session:start). Companions are
 * sent before the primary translate() payload for the same bus event so the
 * client-side session record exists before anything tries to append to it.
 *
 * sessionId() below joins org/run with "__", not ":" — server.mjs's
 * per-session persistence (data/sessions/<id>.jsonl + _index.json, the store
 * GET /api/mastermind/sessions reads on page load) validates the session id
 * against /^(?!.*\.\.)[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/, which rejects colons. A
 * colon-joined id silently fails that check — the event still lands in the
 * raw mastermind-events.jsonl log, but the run never persists to the session
 * index, so a fresh dashboard load never lists it (only a client that was
 * already connected via SSE when session:start fired would show it).
 */
function sessionId(org: string, run: string): string {
  return `${org}__${run}`;
}

/** Classifies a 'status' bus event's free-text msg — shared by companionEvents() and translate() so the two don't drift on what counts as start/stop. */
type StatusKind = 'started' | 'stopped' | 'other';
function classifyStatus(msg: string): StatusKind {
  if (msg.startsWith('org started')) return 'started';
  if (msg === 'org stopped') return 'stopped';
  return 'other';
}
/** Most bus events queued for forwarding at once. A live but hung dashboard
 *  holds each POST up to its 3 s timeout; past this cap events are dropped
 *  instead of piling up (each holds its full payload) for the whole run. */
export const MAX_PENDING_FORWARDS = 1000;

// Module-level single-flight so multiple orgs in one daemon don't double-spawn.
const healAttempted = new Set<string>();

export function attachForwarder(
  bus: OrgBus,
  controlJsonPath = '.monomind/control.json',
  probe: DashboardProbe = realDashboardProbe(),
) {
  let chain: Promise<void> = Promise.resolve();
  let pending = 0;
  let dropped = 0;
  let warnedNoDashboard = false;
  const projectDir = dirname(dirname(controlJsonPath));
  // The recorded dashboard is accepted only if its pid is alive, its server
  // script still exists and, when recorded, its version is this CLI's
  // (dashboard-health.ts). Re-assessed when control.json changes or every
  // 10s, not per event — off Linux the check shells out to `ps`.
  let assessed: { raw: string; at: number; url: string | null; stopPid?: number } | null = null;
  const baseUrl = (): string | null => {
    try {
      if (!existsSync(controlJsonPath)) return null;
      const raw = readFileSync(controlJsonPath, 'utf8');
      if (assessed && assessed.raw === raw && Date.now() - assessed.at < 10_000)
        return assessed.url;
      const c = JSON.parse(raw) as ControlRecord;
      const v = assessDashboard(c, projectDir, probe);
      // Events and the token only go to this machine: another address counts
      // as no dashboard.
      const url = !v.live
        ? null
        : loopbackOrigin(
            typeof c.url === 'string' ? c.url : `http://localhost:${c.port ?? 4242}`,
          ) || null;
      assessed = {
        raw,
        at: Date.now(),
        url,
        ...(!v.live && v.stopPid ? { stopPid: v.stopPid } : {}),
      };
      return url;
    } catch {
      return null;
    }
  };
  const writeControl = (c: ControlRecord): void => {
    // Atomic: other processes read control.json and must never see half a record.
    writeJsonFileAtomic(controlJsonPath, c, false);
    assessed = null;
  };
  /** Stop a stale dashboard proven to be this project's own, and wait for it
   *  to exit — its shutdown removes the dashboard-token it wrote, which must
   *  not race the replacement writing its own. */
  const stopStale = async (pid: number): Promise<void> => {
    if (pid === process.pid) return;
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      return;
    }
    for (let i = 0; i < 25 && probe.isPidAlive(pid); i++)
      await new Promise((r) => setTimeout(r, 200));
  };

  // ── Self-heal (#136): if control.json is missing (or its server dead), the
  // SessionStart hook either never ran or failed. Spawn the dashboard server
  // detached ourselves — same contract control-start.cjs uses: server.mjs
  // takes the port positionally, reports its actual bound port + pid via
  // MONOMIND_BOUND_REPORT, and we write control.json so baseUrl() resolves.
  // Single-flight per control.json path; skipped in tests/CI via the same
  // MONOMIND_CONTROL_NO_SPAWN escape hatch control-start's tests use.
  const healDashboard = async (): Promise<void> => {
    if (process.env.MONOMIND_CONTROL_NO_SPAWN === '1' || process.env.NODE_ENV === 'test') return;
    if (!healAttempted.has(controlJsonPath)) {
      healAttempted.add(controlJsonPath);
      try {
        // Replace, don't pile up: stop the stale dashboard control.json named
        // if it is ours, then reuse one already serving this project (4242-
        // 4251) before starting another — repeated heals used to leave a new
        // server on each port while the old ones kept running.
        const stale = assessed?.stopPid;
        if (stale) {
          await stopStale(stale);
          // it named a dead server: the replacement then claims the primary
          // dashboard-token at once instead of probing the old port first
          unlinkSync(controlJsonPath);
        }
        const found = await findProjectDashboard(projectDir, probe, fetchIdentity, stopStale);
        if (found) {
          writeControl({
            pid: found.pid,
            port: found.port,
            url: `http://localhost:${found.port}`,
            ...(found.server ? { server: found.server } : {}),
            startedAt: new Date().toISOString(),
          });
          return;
        }
        const serverPath = fileURLToPath(new URL('../ui/server.mjs', import.meta.url));
        if (!existsSync(serverPath)) return;
        const reportPath = join(
          dirname(controlJsonPath),
          `.bound-report-orgrt-${process.pid}.json`,
        );
        // o-18 (deliberately out of scope): this spawns `process.execPath`
        // running monomind's OWN ../ui/server.mjs — a first-party process,
        // not a vendor CLI or a user-configured binary — so it falls outside
        // the threat model of "ambient Anthropic creds reaching a binary
        // that isn't Anthropic's own". No omitAnthropicManagedKeys() here.
        const child = spawn(process.execPath, [serverPath, '4242'], {
          detached: true,
          stdio: 'ignore',
          cwd: projectDir,
          env: {
            ...process.env,
            CLAUDE_PROJECT_DIR: projectDir,
            MONOMIND_BOUND_REPORT: reportPath,
          },
        });
        child.on('error', () => {
          /* best-effort — warning above already fired */
        });
        child.unref();
        for (let i = 0; i < 50 && !existsSync(reportPath); i++)
          await new Promise((r) => setTimeout(r, 200));
        if (!existsSync(reportPath)) return;
        const { pid, port } = JSON.parse(readFileSync(reportPath, 'utf8'));
        unlinkSync(reportPath);
        writeControl({
          pid,
          port,
          url: `http://localhost:${port}`,
          server: serverPath,
          version: probe.version,
          startedAt: new Date().toISOString(),
        });
      } catch {
        /* best-effort */
      }
    }
  };

  // src/ui/server.mjs's startServer() writes a per-process auth credential
  // to 'dashboard-token' next to control.json (same .monomind dir) and requires
  // it via a header on every non-GET request. Read fresh each POST since the
  // credential rotates whenever the server restarts.
  // A server that found another live dashboard named in control.json when it
  // started writes its credential to 'dashboard-token-<port>' instead; that
  // per-port file wins when present.
  const readAuthCredential = (url: string): string | null => {
    const port = url.match(/:(\d+)\/?$/)?.[1];
    for (const file of [port ? `dashboard-token-${port}` : null, 'dashboard-token']) {
      if (!file) continue;
      const value = readDashboardToken(join(dirname(controlJsonPath), file));
      if (value) return value;
    }
    return null;
  };

  const post = async (url: string, payload: Record<string, unknown>): Promise<void> => {
    const credential = readAuthCredential(url);
    await fetch(`${url}/api/mastermind/event`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(credential ? { 'x-monomind-token': credential } : {}),
      },
      body: JSON.stringify(payload),
      redirect: 'error',
      signal: AbortSignal.timeout(3000),
    })
      .then((r) => {
        r.body?.cancel();
      })
      .catch(() => {});
  };

  const unsubscribe = bus.subscribe((e: BusEvent) => {
    if (pending >= MAX_PENDING_FORWARDS) {
      if (dropped++ === 0)
        console.warn(
          `[orgrt] Dashboard is not keeping up (${MAX_PENDING_FORWARDS} events pending) — dropping org events until it catches up.`,
        );
      return;
    }
    pending++;
    chain = chain
      .then(async () => {
        const url = baseUrl();
        if (!url) {
          if (!warnedNoDashboard) {
            warnedNoDashboard = true;
            console.warn(
              `[orgrt] No live dashboard (missing, dead or non-loopback ${controlJsonPath}) — org events will not appear on the Neural Control Room. Starting one; or run "monomind ui" manually.`,
            );
          }
          // First no-dashboard event waits for the (single-flight) heal so the
          // org:start/session:start companions aren't lost if a server comes up;
          // later events skip straight through once healAttempted is set.
          await healDashboard();
          const healedUrl = baseUrl();
          if (!healedUrl) return;
          for (const payload of companionEvents(e)) await post(healedUrl, payload);
          await post(healedUrl, translate(e));
          return;
        }
        for (const payload of companionEvents(e)) await post(url, payload);
        await post(url, translate(e));
      })
      .catch(() => {})
      .finally(() => {
        if (--pending === 0 && dropped > 0) {
          console.warn(`[orgrt] Dashboard caught up; ${dropped} org events were dropped.`);
          dropped = 0;
        }
      });
  });

  return {
    settle: () => chain,
    unsubscribe,
    pending: () => pending,
    dropped: () => dropped,
  };
}

const TEXTUAL_EXT = new Set([
  '.md',
  '.txt',
  '.json',
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.py',
  '.sh',
  '.yaml',
  '.yml',
  '.html',
  '.css',
  '.xml',
  '.log',
  '.csv',
]);
function guessMimeType(path: string | undefined): string {
  if (!path) return 'application/octet-stream';
  return TEXTUAL_EXT.has(extname(path).toLowerCase()) ? 'text/plain' : 'application/octet-stream';
}

/**
 * Companion dashboard events a single bus event needs beyond its primary
 * translate() mapping. Currently: org-started -> session:start (registers
 * the run in the client's session list) and org-stopped -> session:complete.
 * Exported for tests.
 */
export function companionEvents(e: BusEvent): Record<string, unknown>[] {
  if (e.type !== 'status') return [];
  const base = { session: sessionId(e.org, e.run), org: e.org, ts: e.ts };
  const msg = e.msg ?? '';
  const kind = classifyStatus(msg);
  if (kind === 'started') {
    const goal = (e.data as { goal?: string } | undefined)?.goal;
    return [{ ...base, type: 'session:start', prompt: goal?.length ? goal : e.org }];
  }
  if (kind === 'stopped') {
    return [{ ...base, type: 'session:complete', status: 'complete', domains: ['ops'] }];
  }
  return [];
}

/** BusEvent → dashboard-native mastermind event. Exported for tests. */
export function translate(e: BusEvent): Record<string, unknown> {
  const base = {
    org: e.org,
    runId: e.run,
    session: sessionId(e.org, e.run),
    domain: 'ops',
    ts: e.ts,
  };
  switch (e.type) {
    case 'chat':
      return { ...base, type: 'org:comms', from: e.from, to: 'all', msg: e.msg };
    case 'message':
    case 'xorg':
      return {
        ...base,
        type: 'org:comms',
        from: e.from,
        to: e.to,
        msg: e.subject ? `[${e.subject}] ${e.msg ?? ''}` : e.msg,
      };
    case 'asset': {
      // content (when PolicyEngine captured a Write snapshot) rides along so the
      // dashboard can diff this exact version later instead of only ever seeing
      // whatever is currently on disk at `path`.
      const content = (e.data as { content?: string } | undefined)?.content;
      return {
        ...base,
        type: 'org:artifact',
        from: e.from,
        artifact: {
          label: basename(e.path ?? 'asset'),
          type: 'file',
          path: e.path,
          mimeType: guessMimeType(e.path),
          ...(content !== undefined ? { content } : {}),
        },
      };
    }
    case 'question': {
      const q =
        (e.data as
          | {
              questionId?: string;
              question?: string;
              blocking?: boolean;
              requestId?: string;
              action?: string;
            }
          | undefined) ?? {};
      return {
        ...base,
        type: 'org:question',
        from: e.from,
        questionId: q.questionId,
        question: q.question,
        // ask_human: does the role wait on the answer? (pre-D4: absent = blocking)
        ...(q.questionId ? { blocking: q.blocking !== false } : {}),
        // approvals.ts reuses this event for tool approvals, keyed by requestId
        ...(q.requestId ? { requestId: q.requestId, action: q.action } : {}),
      };
    }
    case 'status': {
      const msg = e.msg ?? '';
      const kind = classifyStatus(msg);
      if (kind === 'started')
        return {
          ...base,
          type: 'org:start',
          goal: (e.data as { goal?: string } | undefined)?.goal ?? '',
        };
      if (kind === 'stopped') return { ...base, type: 'org:complete' };
      // `role` and `from` both carry the role: readers use either.
      if (msg === 'session starting')
        return {
          ...base,
          type: 'org:agent:online',
          role: e.from,
          from: e.from,
          title: e.from,
          agent_type: e.from,
        };
      if (msg === 'session ended' || msg.startsWith('session error'))
        return { ...base, type: 'org:agent:offline', role: e.from, from: e.from, reason: msg };
      // reason/data carry the task DAG and evidence-gate detail (task-done's evidence).
      return {
        ...base,
        type: 'org:checkpoint',
        progress: msg,
        from: e.from,
        ...(e.reason ? { reason: e.reason } : {}),
        ...(e.data !== undefined ? { data: e.data } : {}),
      };
    }
    default:
      // tool / usage / audit — no native widget; keep raw for run file + SSE
      return { ...e, ...base, type: `org:${e.type}` };
  }
}
