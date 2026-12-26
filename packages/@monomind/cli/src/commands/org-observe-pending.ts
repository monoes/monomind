// packages/@monomind/cli/src/commands/org-observe-pending.ts
//
// `monomind org pending` — one read-only list of everything in this project
// that waits for the person, each with the command that resolves it. It reads
// through the same readers as `org sign --check`, `approvals`, `gates`,
// `questions` and `approve-paths`, and writes nothing.
//
// The org directories are writable by their roles, so every string read from
// them is shown on one bounded line without control characters, and goes into
// a command only when a shell would read it back unchanged.

import { existsSync, lstatSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { approvalCandidates } from '../orgrt/plant-approvals.js';
import { isOpenQuestion, OPERATOR_NOTICE_ROLE } from '../orgrt/question-state.js';
import { projectOrgsDir } from '../orgrt/types.js';
import type { CommandContext, CommandResult } from '../types.js';
import { listOrgConfigFiles, ORG_NAME_RE } from './org-control.js';
import { readApprovals } from './org-observe-approvals.js';
import { readGatesFileStrict } from './org-observe-gates.js';
import { readQuestions } from './org-observe-questions.js';
import { orgJson, printOrgJson } from './org-observe-shared.js';
import { checkOrg } from './org-sign-check.js';

export type PendingKind =
  'signature' | 'approval' | 'gate' | 'question' | 'quarantine' | 'path' | 'unreadable';

/** One entry of `org pending --format json` (doc/commands/org.md). */
export interface PendingItem {
  kind: PendingKind;
  org: string | null;
  role: string | null;
  id: string | null;
  /** Epoch ms it has been waiting since; null when unknown. */
  ts: number | null;
  summary: string;
  command: string;
}

const MAX_SUMMARY = 160;
/** Terminal escape sequences (CSI, OSC and two-byte ones). */
const ESCAPES = /\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)?|\[[0-?]*[ -/]*[@-~]|.)?/g;

/** Text from a model or a file, as one bounded line safe to print. */
export function oneLine(value: unknown, max = MAX_SUMMARY): string {
  const text = String(value ?? '')
    .slice(0, max * 8)
    .replace(ESCAPES, '')
    .replace(/[\s\p{Zl}\p{Zp}]+/gu, ' ')
    .replace(/[\p{Cc}\p{Cf}]/gu, '')
    .trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** `value` as one shell word, or null when no spelling of it can be pasted safely. */
function shellWord(value: unknown): string | null {
  if (typeof value !== 'string' || !value || value.length > 1000) return null;
  if (value.startsWith('-') || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value)) return null;
  // Bare only what bash and zsh both leave alone: a leading `=` is expanded by zsh.
  return /^[\w./:@][\w./:@=-]*$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

/** `monomind org <verb> <args…>`, or `fallback` when an argument cannot be quoted. */
function orgCommandLine(verb: string, args: unknown[], fallback: string): string {
  const words = args.map(shellWord);
  return words.includes(null) ? fallback : `monomind org ${verb} ${words.join(' ')}`;
}

const time = (value: unknown): number | null => (typeof value === 'number' ? value : null);
const text = (value: unknown): string | null => (value ? oneLine(value, 80) : null);

const SIGNATURE_SUMMARY = {
  unsigned: 'org is not signed',
  changed: 'org changed since you signed it',
  'invalid-signature': 'org signature does not verify',
  'forbidden-key': 'org definition has a forbidden key',
  invalid: 'org definition is invalid',
} as const;

/** What the state files of one org hold for the person. */
function orgItems(root: string, org: string): PendingItem[] {
  const items: PendingItem[] = [];
  const add = (kind: PendingKind, fields: Omit<PendingItem, 'kind' | 'org'>) =>
    items.push({ kind, org, ...fields, summary: oneLine(fields.summary) });
  // One unreadable file is an entry of its own, not the end of the list.
  const read = (what: string, listing: string, collect: () => void) => {
    try {
      collect();
    } catch (err) {
      add('unreadable', {
        role: null,
        id: null,
        ts: null,
        summary: `cannot read the ${what}: ${(err as Error).message}`,
        command: `monomind org ${listing} ${org}`,
      });
    }
  };

  read('org definition', 'validate', () => {
    const { state } = checkOrg(root, org);
    if (state === 'signed' || state === 'not-found') return;
    const fix = state === 'invalid' || state === 'forbidden-key' ? 'validate' : 'sign';
    add('signature', {
      role: null,
      id: null,
      ts: Math.round(statSync(join(projectOrgsDir(root), `${org}.json`)).mtimeMs),
      summary: SIGNATURE_SUMMARY[state],
      command: `monomind org ${fix} ${org}`,
    });
  });

  read('approvals', 'approvals', () => {
    for (const a of readApprovals(root, org)) {
      if (a?.approved !== null) continue;
      const list = `monomind org approvals ${org}`;
      const id = a.requestId ? shellWord(a.requestId) : undefined;
      const approve = orgCommandLine('approve', [org, a.roleId, a.action], list);
      add('approval', {
        role: text(a.roleId),
        id: text(a.requestId),
        ts: time(a.ts),
        summary: `${oneLine(a.roleId, 40)} wants ${oneLine(a.action, 60)}${a.input ? `: ${JSON.stringify(a.input)}` : ''}`,
        command:
          id === null ? list : id && approve !== list ? `${approve} --request ${id}` : approve,
      });
    }
  });

  read('gates', 'gates', () => {
    for (const g of readGatesFileStrict(root, org).gates) {
      if (g?.status !== 'pending') continue;
      add('gate', {
        role: text(g.roleId),
        id: text(g.id),
        ts: time(g.createdAt),
        summary: `gate from ${oneLine(g.roleId, 40)}: ${oneLine(g.name, 60)} — ${oneLine(g.description)}`,
        command: orgCommandLine('gate-approve', [org, g.id], `monomind org gates ${org}`),
      });
    }
  });

  read('questions', 'questions', () => {
    for (const q of readQuestions(root, org)) {
      if (!q || !isOpenQuestion(q)) continue;
      const list = `monomind org questions ${org}`;
      const fields = { id: text(q.questionId), ts: time(q.ts) };
      if (q.role === OPERATOR_NOTICE_ROLE) {
        // The notice of paths moved aside: name them, its preamble is long.
        const moved = [...String(q.question).matchAll(/^ {2}(.+?) -> /gm)].map((m) => m[1]);
        add('quarantine', {
          ...fields,
          role: null,
          summary: moved.length ? `moved aside: ${moved.join(', ')}` : String(q.question),
          command: orgCommandLine('questions dismiss', [org, q.questionId], list),
        });
        continue;
      }
      const answer = orgCommandLine('answer', [org, q.questionId], list);
      add('question', {
        ...fields,
        role: text(q.role),
        summary: `${oneLine(q.role, 40)} asks: ${oneLine(q.question)}`,
        command: answer === list ? list : `${answer} "<your answer>"`,
      });
    }
  });
  return items;
}

/** Protected paths the planted-path watch would move aside at its next check. */
function pathItems(root: string, git: boolean): PendingItem[] {
  return approvalCandidates({ root, git }).map((path) => {
    const inOrg = relative(projectOrgsDir(root), path).split(sep)[0];
    let ts: number | null = null;
    try {
      ts = Math.round(lstatSync(path).mtimeMs);
    } catch {
      /* gone meanwhile */
    }
    return {
      kind: 'path' as const,
      org: ORG_NAME_RE.test(inOrg) ? inOrg : null,
      role: null,
      id: oneLine(path, 400),
      ts,
      summary: oneLine(`would be moved aside, approve it if it is yours: ${path}`),
      command: orgCommandLine('approve-paths', [path], 'monomind org approve-paths'),
    };
  });
}

/** Everything waiting for the person, oldest first. `git: false` starts no
 *  process, and so leaves out the check of `.mcp.json` in git work trees. */
export function collectPending(root: string, opts: { git?: boolean } = {}): PendingItem[] {
  const dir = projectOrgsDir(root);
  const orgs = existsSync(dir) ? listOrgConfigFiles(dir).map((f) => f.replace(/\.json$/, '')) : [];
  // Without orgs nothing watches this project's paths.
  if (!orgs.length) return [];
  const items = orgs.flatMap((org) => orgItems(root, org));
  try {
    items.push(...pathItems(root, opts.git !== false));
  } catch (err) {
    items.push({
      kind: 'unreadable',
      org: null,
      role: null,
      id: null,
      ts: null,
      summary: oneLine(`cannot check protected paths: ${(err as Error).message}`),
      command: 'monomind org approve-paths',
    });
  }
  return items.sort((a, b) => (a.ts ?? Infinity) - (b.ts ?? Infinity));
}

function age(ts: number | null): string {
  if (ts === null) return '?';
  const minutes = Math.floor(Math.max(0, Date.now() - ts) / 60_000);
  if (minutes < 60) return `${minutes}m`;
  return minutes < 48 * 60 ? `${Math.floor(minutes / 60)}h` : `${Math.floor(minutes / 1440)}d`;
}

/** `org pending [--format json]` */
export const pendingAction = async (ctx: CommandContext): Promise<CommandResult> => {
  const items = collectPending(ctx.cwd);
  if (orgJson(ctx)) return printOrgJson({ v: 1, items });
  if (!items.length) {
    console.log('Nothing is waiting for you.');
    return { success: true };
  }
  const width = Math.max(...items.map((i) => (i.org ?? '-').length));
  for (const i of items)
    console.log(
      `${(i.org ?? '-').padEnd(width)}  ${age(i.ts).padStart(4)}  ${i.summary}  → ${i.command}`,
    );
  if (items.some((i) => ['approval', 'gate', 'question'].includes(i.kind)))
    console.log('To refuse instead: org deny, org gate-reject, org questions dismiss.');
  return { success: true };
};
