// packages/@monomind/cli/src/orgrt/plant-notices.ts
/** What the planted-path watch (planted-paths.ts) tells the operator. */
import { isGeneratedMcpJson, isMcpJson } from './plant-content.js';
import type { PlantFinding } from './planted-paths.js';
import { OPERATOR_NOTICE_ROLE } from './question-state.js';

const sq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** The operator-facing text, built from the in-memory findings. */
export function quarantineMessage(org: string | undefined, findings: PlantFinding[]): string {
  const moved = findings.filter((f) => f.quarantined);
  const failed = findings.filter((f) => f.error);
  const hasGeneratedMcp = moved.some(
    (f) => isMcpJson(f.path) && !!f.quarantined && isGeneratedMcpJson(f.quarantined),
  );
  return [
    `${org ? `org ${org}` : 'monomind'}: ${findings.length} path(s) that the operator's own sessions trust appeared, and a role may have planted them. They were moved aside, not deleted.`,
    ...moved.map((f) => `  ${f.path} -> ${f.quarantined}`),
    ...failed.map(
      (f) =>
        `  ${f.path}: could NOT be moved (${f.error}) — inspect it before opening a Claude Code session here`,
    ),
    hasGeneratedMcp
      ? 'Note: `monomind init` writes .mcp.json without auto-approving it; restore it below and run `monomind org approve-paths .mcp.json` in a terminal (or commit .mcp.json) to keep it for org runs.'
      : '',
    moved.length ? 'If you created one yourself, restore it and approve it:' : '',
    ...moved.map(
      (f) =>
        `  mv ${sq(f.quarantined as string)} ${sq(f.path)} && monomind org approve-paths ${sq(f.path)}`,
    ),
  ]
    .filter(Boolean)
    .join('\n');
}

export type Notifier = {
  bus?: { emit(e: Record<string, unknown>): void };
  askHuman?: (role: string, question: string, blocking?: boolean) => Promise<string>;
};

/** The first-look notice as an audit event on the run's bus. */
export function firstLookAudit(n: () => Notifier) {
  return (msg: string, trusted: string[]): void => {
    n().bus?.emit({ type: 'audit', reason: 'claude-config-first-look', msg, data: { trusted } });
  };
}

/** An audit event for every move; a warning and a notice in the operator's
 *  inbox (under no role, so nothing is ever delivered to one) for what was
 *  not reported before. False when the notice had nowhere to go. */
export function plantNotifier(org: string, n: () => Notifier) {
  return async (findings: PlantFinding[]): Promise<boolean> => {
    const { bus, askHuman } = n();
    bus?.emit({
      type: 'audit',
      reason: 'planted-path-quarantined',
      msg: quarantineMessage(org, findings),
      data: { findings },
    });
    const fresh = findings.filter((f) => !f.seen);
    if (!fresh.length) return true;
    const msg = quarantineMessage(org, fresh);
    console.warn(`[orgrt] ${msg}`);
    if (!askHuman) return false;
    await askHuman(OPERATOR_NOTICE_ROLE, `[for the operator] ${msg}`, false);
    return true;
  };
}
