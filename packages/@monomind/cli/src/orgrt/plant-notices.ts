// packages/@monomind/cli/src/orgrt/plant-notices.ts
/** What the planted-path watch (planted-paths.ts) tells the operator. */
import { homedir } from 'node:os';
import { join } from 'node:path';
import { isGeneratedMcpJson, isMcpJson, realPathOf } from './plant-content.js';
import type { PlantFinding } from './planted-paths.js';
import { OPERATOR_NOTICE_ROLE } from './question-state.js';

const sq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** The operator-facing text, built from the in-memory findings. */
export function quarantineMessage(
  org: string | undefined,
  findings: PlantFinding[],
  orgRoot?: string,
): string {
  const moved = findings.filter((f) => f.quarantined);
  const failed = findings.filter((f) => f.error);
  const rootMcp = orgRoot ? realPathOf(join(orgRoot, '.mcp.json')) : undefined;
  const homeMcp = realPathOf(join(homedir(), '.mcp.json'));
  const rootMcpFinding =
    rootMcp && rootMcp !== homeMcp
      ? moved.find(
          (f) =>
            isMcpJson(f.path) &&
            realPathOf(f.path) === rootMcp &&
            !!f.quarantined &&
            isGeneratedMcpJson(f.quarantined),
        )
      : undefined;
  return [
    `${org ? `org ${org}` : 'monomind'}: ${findings.length} path(s) that the operator's own sessions trust appeared, and a role may have planted them. They were moved aside, not deleted.`,
    ...moved.map((f) => `  ${f.path} -> ${f.quarantined}`),
    ...failed.map(
      (f) =>
        `  ${f.path}: could NOT be moved (${f.error}) — inspect it before opening a Claude Code session here`,
    ),
    rootMcpFinding
      ? `Note: check ${sq(rootMcpFinding.quarantined as string)} first — \`monomind init\` normally writes only the \`monomind\` (and optional \`monoes\`) \`mcpServers\` entry to ${sq(rootMcpFinding.path)} without auto-approving it. Restore it below and run \`monomind org approve-paths ${sq(rootMcpFinding.path)}\` in a terminal (or commit it) only if you ran \`monomind init\` here and nothing else changed the file.`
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
export function plantNotifier(org: string, n: () => Notifier, orgRoot?: string) {
  return async (findings: PlantFinding[]): Promise<boolean> => {
    const { bus, askHuman } = n();
    bus?.emit({
      type: 'audit',
      reason: 'planted-path-quarantined',
      msg: quarantineMessage(org, findings, orgRoot),
      data: { findings },
    });
    const fresh = findings.filter((f) => !f.seen);
    if (!fresh.length) return true;
    const msg = quarantineMessage(org, fresh, orgRoot);
    console.warn(`[orgrt] ${msg}`);
    if (!askHuman) return false;
    await askHuman(OPERATOR_NOTICE_ROLE, `[for the operator] ${msg}`, false);
    return true;
  };
}
