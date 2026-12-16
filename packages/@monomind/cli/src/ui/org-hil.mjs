// Human-in-the-loop actions for the dashboard: approvals, decision gates,
// ask_human answers and dismissals, and human chat messages for Org Runtime v2 orgs.
//
// Same shape as the `monomind org approve|deny|gate-*|answer` commands
// (commands/org-observe.ts): when a daemon hosts the org, the decision goes to
// its operator-only routes with the operator credential, and the daemon both
// records it and wakes the waiting role. When no daemon hosts the org, the
// decision is recorded in the org's own files, where the next run finds it.
// Unlike the CLI, a live daemon that REJECTS the call is reported as an error
// instead of falling back to a file write the daemon would overwrite.

import { randomBytes } from 'node:crypto';
import path from 'node:path';
// Compiled from orgrt/*.ts, like forwarder.js in routes-org-runs.mjs.
import { lookupOrg, normalizeRoot, readOperatorCredential } from '../orgrt/broker.js';
import { queueMessage } from '../orgrt/inbox.js';
import {
  closedQuestionReason,
  dismissalNote,
  isOpenQuestion,
  roleRemovedFromOrgDef,
} from '../orgrt/question-state.js';
import { monomindDir } from '../utils/setup-dir.mjs';
import fs from './project-fs.mjs';

/** Recorded as resolvedBy on everything decided here (normalizeResolver-valid). */
export const DASHBOARD_RESOLVER = 'human:dashboard';

const orgDir = (root, org) => path.join(monomindDir(root), 'orgs', org);

class HilError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/** Read `<orgDir>/<file>` → its `key` array. Missing file → []. A file that
 *  exists but can't be parsed THROWS: callers rewrite what this returns, and
 *  rewriting from [] would erase every other entry. */
function readList(root, org, file, key) {
  const p = path.join(orgDir(root, org), file);
  let raw;
  try {
    raw = fs.readFileSync(p, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw new HilError(500, `cannot read ${p}: ${err.message}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new HilError(500, `${p} is not valid JSON (${err.message})`);
  }
  const list = parsed?.[key] ?? [];
  if (!Array.isArray(list)) throw new HilError(500, `${p}: "${key}" is not an array`);
  return list;
}

/** Write `text` to `dest` via a fresh temp file and a rename. Roles can write
 *  into the org directory, so the temp name is unpredictable and created
 *  exclusively (O_EXCL): a link planted there fails the open instead of
 *  redirecting the dashboard's write to a file of the link's choosing. */
export function writeFileAtomic(dest, text, io = fs) {
  const tmp = `${dest}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  const fd = io.openSync(tmp, 'wx', 0o600);
  try {
    try {
      io.writeFileSync(fd, text);
    } finally {
      io.closeSync(fd);
    }
    io.renameSync(tmp, dest);
  } catch (err) {
    io.rmSync(tmp, { force: true });
    throw err;
  }
}

function writeList(root, org, file, key, list) {
  const dir = orgDir(root, org);
  fs.mkdirSync(dir, { recursive: true });
  writeFileAtomic(path.join(dir, file), JSON.stringify({ [key]: list }, null, 2));
}

/** The broker entry of the daemon hosting `org` for THIS project, or null.
 *  The registry is machine-wide and keyed by name, so a same-named org in
 *  another project must not receive this project's decisions. An entry that
 *  predates the root field (M4) is taken as this project's. */
export function hostingDaemon(root, org) {
  const remote = lookupOrg(org);
  if (!remote) return null;
  if (remote.root && remote.root !== normalizeRoot(root)) return null;
  return remote;
}

/** POST to the hosting daemon's operator-only `route`. Returns null when no
 *  live daemon hosts `org` for `root`; otherwise the daemon's verdict. */
async function callDaemon(root, org, route, body) {
  const remote = hostingDaemon(root, org);
  if (!remote) return null;
  const cred = readOperatorCredential(org);
  if (!cred)
    throw new HilError(
      503,
      `org "${org}" is running, but its operator credential (~/.monomind/orgrt-operator/${org}.json) is missing — the dashboard cannot act for a human`,
    );
  let res;
  try {
    res = await fetch(`${remote.url}${route}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-monomind-cred': cred },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
  } catch (err) {
    throw new HilError(502, `org "${org}" daemon unreachable: ${err.message}`);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.ok) {
    // The daemon's 401/403 is about the dashboard's operator credential, not
    // the browser's session: passed through they read as a dashboard sign-in
    // failure, so they become a bad-gateway (502) with the daemon's message.
    throw new HilError(
      res.status === 401 || res.status === 403 ? 502 : res.status >= 400 ? res.status : 502,
      data.error || data.receipt || `daemon returned ${res.status}`,
    );
  }
  return data;
}

function approvalStatus(a) {
  if (a.approved === true) return 'approved';
  if (a.approved === false) return 'denied';
  return 'pending';
}

/** The org's tool/action approvals (`<org>/approvals.json`), newest first.
 *  An approval request lives in the daemon's memory and ends with its run —
 *  no daemon reads approvals.json back — so while no daemon hosts the org a
 *  pending one is 'expired': nothing is waiting for the answer. */
export function listApprovals(root, org) {
  const live = !!hostingDaemon(root, org);
  return readList(root, org, 'approvals.json', 'approvals')
    .map((a) => ({
      id: a.requestId || null,
      roleId: a.roleId,
      action: a.action,
      input: a.input || null,
      status: approvalStatus(a) === 'pending' && !live ? 'expired' : approvalStatus(a),
      ts: a.ts || null,
      resolvedBy: a.resolvedBy || null,
      resolvedAt: a.resolvedAt || null,
    }))
    .sort((a, b) => (b.ts || 0) - (a.ts || 0));
}

/** The org's decision gates (`<org>/gates.json`), newest first. */
export function listGates(root, org) {
  return readList(root, org, 'gates.json', 'gates')
    .map((g) => ({
      id: g.id,
      name: g.name,
      description: g.description,
      roleId: g.roleId,
      status: g.status || 'pending',
      createdAt: g.createdAt || null,
      resolvedBy: g.resolvedBy || null,
      resolvedAt: g.resolvedAt || null,
      resolution: g.resolution || null,
    }))
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
}

/** The org's ask_human questions. `blocking` is false only when the role said
 *  it can carry on without an answer; pre-D4 records read as blocking. */
export function listQuestions(root, org) {
  return readList(root, org, 'questions.json', 'questions').map((q) => ({
    ...q,
    blocking: q.blocking !== false,
  }));
}

/** Everything awaiting a human across every org in `root`. */
export function pendingForProject(root) {
  const base = path.join(monomindDir(root), 'orgs');
  const out = { questions: [], approvals: [], gates: [], errors: [] };
  let entries = [];
  try {
    entries = fs.readdirSync(base, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    if (!e.isDirectory() || !/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(e.name)) continue;
    const org = e.name;
    // One unreadable file must not hide the org's other two.
    for (const [list, key] of [
      [listQuestions, 'questions'],
      [listApprovals, 'approvals'],
      [listGates, 'gates'],
    ]) {
      try {
        for (const item of list(root, org)) out[key].push({ org, ...item });
      } catch (err) {
        out.errors.push({ org, error: err.message });
      }
    }
  }
  return out;
}

export async function resolveApproval(root, org, requestId, approved) {
  const entry = readList(root, org, 'approvals.json', 'approvals').find(
    (a) => a.requestId === requestId,
  );
  if (!entry) throw new HilError(404, `approval "${requestId}" not found for org "${org}"`);
  if (entry.approved !== null)
    throw new HilError(409, `approval "${requestId}" already ${approvalStatus(entry)}`);
  const ended = `approval "${requestId}" ended with the run that asked for it; the role asks again when it needs to`;
  let live;
  try {
    live = await callDaemon(root, org, '/api/set-approval', {
      org,
      role: entry.roleId,
      action: entry.action,
      approved,
      resolvedBy: DASHBOARD_RESOLVER,
      requestId,
    });
  } catch (err) {
    // A daemon started since (e.g. `--resume` in a new process) holds only
    // the approvals its own run asked for.
    if (err instanceof HilError && err.status === 404) {
      // …or someone resolved it first: the daemon writes the file before it answers.
      const now = readList(root, org, 'approvals.json', 'approvals').find(
        (a) => a.requestId === requestId,
      );
      if (now && now.approved !== null)
        throw new HilError(409, `approval "${requestId}" already ${approvalStatus(now)}`);
      throw new HilError(409, ended);
    }
    throw err;
  }
  if (live) return { delivery: 'live' };
  // Unlike gates and answers, nothing reads a recorded approval back: the
  // request lived in the daemon's memory, and a new run asks again.
  throw new HilError(409, `no running daemon hosts org "${org}" for this project — ${ended}`);
}

export async function resolveGate(root, org, gateId, approved, resolution) {
  const gate = readList(root, org, 'gates.json', 'gates').find((g) => g.id === gateId);
  if (!gate) throw new HilError(404, `gate "${gateId}" not found for org "${org}"`);
  if (gate.status !== 'pending')
    throw new HilError(409, `gate "${gateId}" already resolved (${gate.status})`);
  const live = await callDaemon(root, org, '/api/resolve-gate', {
    org,
    gateId,
    approved,
    resolution,
    resolvedBy: DASHBOARD_RESOLVER,
  });
  if (live) return { delivery: 'live' };
  const fresh = readList(root, org, 'gates.json', 'gates');
  const idx = fresh.findIndex((g) => g.id === gateId);
  if (idx === -1 || fresh[idx].status !== 'pending')
    throw new HilError(409, `gate "${gateId}" was resolved meanwhile`);
  fresh[idx] = {
    ...fresh[idx],
    status: approved ? 'approved' : 'rejected',
    resolvedAt: Date.now(),
    resolvedBy: DASHBOARD_RESOLVER,
    ...(resolution ? { resolution } : {}),
  };
  writeList(root, org, 'gates.json', 'gates', fresh);
  return { delivery: 'recorded' };
}

export async function answerQuestion(root, org, questionId, answer) {
  const q = readList(root, org, 'questions.json', 'questions').find(
    (x) => x.questionId === questionId,
  );
  if (!q) throw new HilError(404, `question "${questionId}" not found for org "${org}"`);
  const closed = closedQuestionReason(questionId, q);
  if (closed) throw new HilError(409, closed);
  const live = await callDaemon(root, org, '/api/answer-question', {
    org,
    role: q.role,
    questionId,
    answer,
    resolvedBy: DASHBOARD_RESOLVER,
  });
  if (live) return { delivery: live.delivery === 'skipped' ? 'skipped' : 'live', role: q.role };
  const fresh = readList(root, org, 'questions.json', 'questions');
  const freshQ = fresh.find((x) => x.questionId === questionId);
  if (freshQ && !isOpenQuestion(freshQ))
    throw new HilError(409, `question "${questionId}" was answered or dismissed meanwhile`);
  // #572: a role removed from the org definition never runs again — record
  // the answer without queueing it for nobody.
  const skipped = roleRemovedFromOrgDef(root, org, q.role);
  // Queue BEFORE marking answered (daemon.answerQuestion's rule): a failed
  // append must leave the question pending and answerable.
  const queued =
    skipped ||
    queueMessage(root, org, {
      fromQualified: 'human',
      toRole: q.role,
      subject: `answer:${questionId}`,
      body: `question: ${q.question}\n\nanswer: ${answer}`,
      ts: Date.now(),
    });
  if (!queued) throw new HilError(500, 'could not queue the answer — it was NOT recorded, retry');
  const now = Date.now();
  const answered = { answer, answeredAt: now, resolvedBy: DASHBOARD_RESOLVER };
  const merged = fresh.some((x) => x.questionId === questionId)
    ? fresh.map((x) => (x.questionId === questionId ? { ...x, ...answered } : x))
    : [...fresh, { ...q, ...answered }];
  writeList(root, org, 'questions.json', 'questions', merged);
  return { delivery: skipped ? 'skipped' : 'queued', role: q.role };
}

/** #572: close a pending question without an answer — live through the
 *  daemon's operator-only route, else recorded here with a note queued for
 *  the asking role (none for a role removed from the org definition). */
export async function dismissQuestion(root, org, questionId, reason) {
  const q = readList(root, org, 'questions.json', 'questions').find(
    (x) => x.questionId === questionId,
  );
  if (!q) throw new HilError(404, `question "${questionId}" not found for org "${org}"`);
  const closed = closedQuestionReason(questionId, q);
  if (closed) throw new HilError(409, closed);
  const live = await callDaemon(root, org, '/api/dismiss-question', {
    org,
    questionId,
    ...(reason ? { reason } : {}),
    resolvedBy: DASHBOARD_RESOLVER,
  });
  if (live) return { delivery: live.delivery || 'live', role: q.role };
  const fresh = readList(root, org, 'questions.json', 'questions');
  const freshQ = fresh.find((x) => x.questionId === questionId);
  if (freshQ && !isOpenQuestion(freshQ))
    throw new HilError(409, `question "${questionId}" was answered or dismissed meanwhile`);
  // The note is best-effort; the dismissal is recorded either way.
  const queued =
    !roleRemovedFromOrgDef(root, org, q.role) &&
    queueMessage(root, org, {
      fromQualified: 'human',
      toRole: q.role,
      subject: `dismissed:${questionId}`,
      body: dismissalNote(q.question, reason),
      ts: Date.now(),
    });
  const dismissal = {
    state: 'dismissed',
    dismissedAt: Date.now(),
    ...(reason ? { dismissReason: reason } : {}),
    resolvedBy: DASHBOARD_RESOLVER,
  };
  const merged = freshQ
    ? fresh.map((x) => (x.questionId === questionId ? { ...x, ...dismissal } : x))
    : [...fresh, { ...q, ...dismissal }];
  writeList(root, org, 'questions.json', 'questions', merged);
  return { delivery: queued ? 'queued' : 'skipped', role: q.role };
}

/** Deliver `text` to `role`: live into its mailbox, else into the org's
 *  inbox, which the daemon drains when the org next starts. */
export async function sendHumanMessage(root, org, role, text) {
  const live = await callDaemon(root, org, '/api/human-message', { org, role, text });
  if (live) return { delivery: 'live' };
  const queued = queueMessage(root, org, {
    fromQualified: 'human',
    toRole: role,
    subject: 'message from human',
    body: text,
    ts: Date.now(),
  });
  if (!queued) throw new HilError(500, 'could not queue the message');
  return { delivery: 'queued' };
}

/** Map a thrown error to an HTTP status + message. */
export function hilErrorStatus(err) {
  return { status: err instanceof HilError ? err.status : 500, error: err.message };
}
