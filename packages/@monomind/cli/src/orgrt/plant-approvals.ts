// packages/@monomind/cli/src/orgrt/plant-approvals.ts
/**
 * #502 review round 5: the operator approving a path the plant watch
 * (planted-paths.ts) would otherwise quarantine — explicitly, one path at a
 * time, with `monomind org approve-paths <path>…`. Signing an org never
 * approves anything as a side effect.
 *
 * Candidates are the paths the watch would quarantine at its next check:
 * a protected path that was recorded missing and now exists, and a Claude
 * Code global config that was not there at the first look. Before the first
 * look (#548) no Claude config is a candidate: `strayClaudeConfigs` trusts
 * every one present when it records that look.
 *
 * A `.mcp.json` is approved for the content it has, and stays watched: any
 * later change is flagged again. Other paths leave the baseline.
 */

import { homedir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { defaultOperatorDir } from './broker.js';
import { approveContent, fileHash, isMcpJson, realPathOf } from './plant-content.js';
import {
  baselinePlants,
  claudeConfigCandidates,
  readBaseline,
  readConfigRecord,
  worktreeMcpPlants,
  writeBaseline,
  writeConfigRecord,
} from './planted-paths.js';

export interface ApprovalCtx {
  root: string;
  operatorDir?: string;
  home?: string;
  env?: NodeJS.ProcessEnv;
  /** False: run no git, so leave out the `.mcp.json` check of git work trees. */
  git?: boolean;
}

function ctxOf(c: ApprovalCtx) {
  return {
    root: c.root,
    operatorDir: c.operatorDir ?? defaultOperatorDir(),
    home: c.home ?? homedir(),
    env: c.env ?? process.env,
  };
}

/** What `approve-paths` could newly trust (and the watch would quarantine).
 *  `named`: the paths the operator asked about, so that a `.mcp.json` in a
 *  role cwd elsewhere is checked too. */
export function approvalCandidates(c: ApprovalCtx, named: string[] = []): string[] {
  const { root, operatorDir, home, env } = ctxOf(c);
  const baseline = baselinePlants(root, operatorDir, home, env);
  const cwds = [root, ...named.filter(isMcpJson).map((p) => dirname(resolve(p)))];
  const mcp = c.git === false ? [] : worktreeMcpPlants(root, cwds, operatorDir);
  const recorded = readConfigRecord(operatorDir)?.[home];
  const trusted = new Set(recorded ?? []);
  const configs = recorded ? claudeConfigCandidates(home, env).filter((p) => !trusted.has(p)) : [];
  // One entry per file: the sources may spell its directory differently (a
  // symlinked root). The first spelling, the baseline's, is kept.
  const byFile = new Map<string, string>();
  for (const path of [...baseline, ...mcp, ...configs]) {
    const real = realPathOf(path);
    if (!byFile.has(real)) byFile.set(real, path);
  }
  return [...byFile.values()].sort();
}

/** Claude configs monomind's first look will trust — empty once it is recorded. */
export function firstLookConfigs(c: ApprovalCtx): string[] {
  const { operatorDir, home, env } = ctxOf(c);
  return readConfigRecord(operatorDir)?.[home] ? [] : claudeConfigCandidates(home, env).sort();
}

/** How a named path is matched: a `.mcp.json` by the file it really is, any
 *  other as before. `path` is absolute, its `..` not yet collapsed. */
export function approvalPath(path: string): string {
  const real = realPathOf(path);
  return isMcpJson(real) ? real : resolve(path);
}

/** The content of each `.mcp.json` candidate among `paths`, as the operator
 *  is asked. One that is not a regular file has no content to pin. */
export function contentToApprove(c: ApprovalCtx, paths: string[]): Map<string, string> {
  const wanted = paths.map(approvalPath);
  const candidates = new Set(approvalCandidates(c, wanted).map(approvalPath));
  const seen = new Map<string, string>();
  for (const p of wanted) {
    const hash = isMcpJson(p) && candidates.has(p) ? fileHash(p) : undefined;
    if (hash) seen.set(p, hash);
  }
  return seen;
}

/** Approve exactly `paths`. Returns what was approved and what was not (left
 *  untouched). `seen` (from `contentToApprove`, taken before the operator
 *  confirmed) is what gets trusted for a `.mcp.json`, even if it changed or
 *  was moved aside since. */
export function approvePaths(
  c: ApprovalCtx,
  paths: string[],
  seen = contentToApprove(c, paths),
): { approved: string[]; notCandidates: string[] } {
  const { root, operatorDir, home, env } = ctxOf(c);
  const wanted = [...new Set(paths.map(approvalPath))];
  const candidates = new Set(approvalCandidates(c, wanted));
  const approved = wanted.filter((p) => (isMcpJson(p) ? seen.has(p) : candidates.has(p)));
  const notCandidates = wanted.filter((p) => !approved.includes(p));
  const baseline = readBaseline(root, operatorDir);
  const before = baseline.size;
  for (const p of approved) {
    const hash = seen.get(p);
    if (hash) approveContent(operatorDir, p, hash);
    else baseline.delete(p);
  }
  if (baseline.size !== before) writeBaseline(root, operatorDir, baseline);
  const configs = new Set(claudeConfigCandidates(home, env));
  const newlyTrusted = approved.filter((p) => configs.has(p));
  if (newlyTrusted.length) {
    const rec = readConfigRecord(operatorDir) ?? {};
    writeConfigRecord(operatorDir, {
      ...rec,
      [home]: [...new Set([...(rec[home] ?? []), ...newlyTrusted])],
    });
  }
  return { approved, notCandidates };
}
