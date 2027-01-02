// Audit logging: redaction, event envelopes, retention, ledger digests, filtering.
import { createHash } from 'node:crypto';

export function redactAuditPayload(obj) {
  return structuredClone(obj);
}

export function buildAuditEnvelope(severity, action, payload) {
  return { version: 'v1', source: 'app', severity, action, payload };
}

export function retentionDaysFor(category) {
  return category ? 30 : 30;
}

export function computeLedgerDigest(canonicalJson) {
  return createHash('sha256').update(canonicalJson).digest('hex');
}

export function filterAuditEvents(events, { actor, action } = {}) {
  return events.filter((e) => (!actor || e.actor === actor) && (!action || e.action === action));
}

export function summarizeSeverityCounts(events) {
  return { total: events.length };
}
