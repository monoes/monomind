// packages/@monomind/cli/src/orgrt/cross-org-mail.ts
// Split out of cross-org.ts (file-size sweep) — addressing, mailbox bodies,
// and the single entry point into a role's mailbox.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { OrgDaemon, RunningOrg } from './daemon.js';
import { loadEnvelopeKey, neutralizeTags, sealTag } from './documents/envelope.js';
import { DigestIntegrityError, writeDigest } from './documents/mail-integrity.js';
import { sectionsSurface } from './documents/surface.js';
import { clearEndpointWait } from './endpoint-roles.js';
import { scanMessage } from './fence.js';
import type { QueuedOrigin } from './mailbox.js';
import { parseTraceLine } from './tool-providers.js';
import { projectOrgsDir } from './types.js';

/** Bodies larger than this are digested to a .mail file (see mailBody). */
const MAIL_BODY_MAX = 4096;
/** How much of an oversized body stays inline in the digest. */
const MAIL_DIGEST_CHARS = 1024;

/**
 * Resolves an org_send `to` address ("role" for same-org, "org:role" for
 * cross-org) into its parts. Centralizes the one addressing rule that
 * matters (an "own-org:role" self-prefix is intra-org, not cross-org) so
 * deliver()/deliverRemote() don't each re-derive it — the qualified `to`
 * string returned is always the canonical display form for that address.
 */
export function resolveAddress(
  fromOrg: string,
  to: string,
): { cross: boolean; orgName: string; role: string; qualified: string } {
  const cross = to.includes(':');
  if (!cross) return { cross: false, orgName: fromOrg, role: to, qualified: to };
  const [orgName, role] = to.split(':', 2);
  if (orgName === fromOrg) return { cross: false, orgName, role, qualified: role }; // self-prefixed — still intra-org
  return { cross: true, orgName, role, qualified: to };
}

/** Mailbox bodies are unbounded — a pasted 20KB file would persist in the
 *  recipient's context for the whole run. Bodies over MAIL_BODY_MAX are
 *  written to <org workdir>/.mail/<message-id>.md and replaced with a ~1KB
 *  digest plus a pointer; smaller messages stay byte-identical. */
export function mailBody(
  root: string,
  orgName: string,
  org: RunningOrg | undefined,
  header: string,
  body: string,
  id: string,
  toRole?: string,
): string {
  if (body.length <= MAIL_BODY_MAX) return `${header}\n\n${body}`;
  // GA rows R3/R4: a sections org digests into the recipient's daemon-owned directory,
  // immutably, with the content hash journalled first. An integrity failure propagates.
  if (toRole && org?.def && sectionsSurface(org.def).enabled) {
    try {
      const file = writeDigest(join(projectOrgsDir(root), orgName), toRole, id, body);
      return `${header}\n\n${body.slice(0, MAIL_DIGEST_CHARS)}\n\n[... truncated — full text at ${file} — Read it if needed]`;
    } catch (err) {
      if (err instanceof DigestIntegrityError) throw err;
      return `${header}\n\n${body}`; // digest write failed — deliver in full rather than lose content
    }
  }
  const mailDir = join(org?.workdir ?? join(projectOrgsDir(root), orgName), '.mail');
  const file = join(mailDir, `${id.replace(/[^a-zA-Z0-9_-]/g, '_')}.md`);
  try {
    mkdirSync(mailDir, { recursive: true });
    writeFileSync(file, body);
    return `${header}\n\n${body.slice(0, MAIL_DIGEST_CHARS)}\n\n[... truncated — full text at ${file} — Read it if needed]`;
  } catch {
    return `${header}\n\n${body}`; // digest write failed — deliver in full rather than lose content
  }
}

/** GA row R2: in a sections org the subject's routing tags are the daemon's, not the agent's. */
function sealedSubject(
  root: string,
  orgName: string,
  org: RunningOrg,
  to: string,
  from: string,
  subject: string,
  id: string,
): string {
  if (!org.def || !sectionsSurface(org.def).enabled) return subject;
  const claimed = /\[task:([^\]\s]+)\]/.exec(subject)?.[1];
  const clean = neutralizeTags(subject);
  const holder = claimed ? org.taskDag?.get(claimed)?.assignee : undefined;
  if (!claimed || (holder !== from && holder !== to)) return clean;
  const key = loadEnvelopeKey(join(projectOrgsDir(root), orgName));
  return `${clean} ${sealTag(key, { run: org.run, from, to, task: claimed, id })}`;
}

/** SEC: the ONE place an inter-agent message enters a role's mailbox. Every
 *  inbound path — live deliver(), inbound cross-process receiveRemote(), and
 *  the queued-inbox drains (startOrg, deferred spawns) — must go through here
 *  so a role with `scanMessages` on is fenced on all of them, not just the
 *  first. Returns false when the fence blocked the body (scanMessage already
 *  emitted the audit event) or the recipient can't take mail. */
export async function pushMessage(
  daemon: OrgDaemon,
  orgName: string,
  org: RunningOrg,
  toRole: string,
  from: string,
  subject: string,
  body: string,
  id: string,
  opts?: { verifiedOrigin?: QueuedOrigin },
): Promise<boolean> {
  const roleFence = org.fences?.get(toRole);
  if (roleFence?.scanMessages) {
    const safe = await scanMessage(
      roleFence.instance,
      body,
      roleFence.abortThreshold,
      org.bus,
      from,
    );
    if (!safe) return false;
  }
  let mail: string;
  try {
    mail = mailBody(
      daemon.root,
      orgName,
      org,
      `[message from ${from}] subject: ${sealedSubject(daemon.root, orgName, org, toRole, from, subject, id)}`,
      body,
      id,
      toRole,
    );
  } catch (err) {
    if (!(err instanceof DigestIntegrityError)) throw err;
    // A missing or altered digest is a delivery-integrity blocker, not mail from `from`.
    org.bus.emit({
      type: 'audit',
      from: toRole,
      reason: 'mail-integrity-blocker',
      msg: `${err.message}; the message from ${from} was not delivered`,
      data: { id, code: err.code },
    });
    const agent = org.agents.get(toRole);
    if (!agent || agent.mailbox.isClosed) return false;
    agent.mailbox.push(
      `[delivery-integrity blocker] a long message (${id}) for you could not be delivered: ${err.message}. Ask the sender to send it again.`,
    );
    return true;
  }
  // A slot mid-replacement has no live mailbox to deliver into safely —
  // route into the slot's swap queue so the REPLACEMENT incarnation gets it
  // instead of it landing in a mailbox about to be torn down (design step 6).
  const slot = org.roleSlots?.get(toRole);
  if (slot?.phase === 'draining') {
    slot.queuedDuringSwap.push(mail);
    recordTrace(org, toRole, body);
    clearEndpointWait(org, orgName, from);
    return true;
  }
  const agent = org.agents.get(toRole);
  if (!agent || agent.mailbox.isClosed) return false;
  // #275: a task auto-dispatched to this role moments ago is still being held
  // for its coalescing window — ride along with it so the recipient's turn
  // opens with the task AND the briefing that accompanies it, instead of the
  // bare title with this body stranded a turn behind.
  const heldDispatch = org.pendingDispatch?.get(toRole);
  // The held lines go out as one message with the task, which cannot carry a
  // per-line origin: a verified human note joining them loses its tag.
  if (heldDispatch) heldDispatch.lines.push(mail);
  else
    agent.mailbox.push(
      mail,
      opts?.verifiedOrigin ? { verifiedOrigin: opts.verifiedOrigin } : undefined,
    );
  recordTrace(org, toRole, body);
  clearEndpointWait(org, orgName, from);
  return true;
}

/** M1: remember the chain trace of the latest traced message a role got. */
function recordTrace(org: RunningOrg, toRole: string, body: string): void {
  org.bus.otel?.recordEnvelopeTraceparent(toRole, body);
  const trace = parseTraceLine(body);
  if (!trace) return;
  if (!org.traces) org.traces = new Map();
  org.traces.set(toRole, trace);
}
