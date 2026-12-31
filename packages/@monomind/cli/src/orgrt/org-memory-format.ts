// packages/@monomind/cli/src/orgrt/org-memory-format.ts
// Role capability formatting, write-authority checks, and quoted-material
// grouping for org memory recall and org KG search.

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { KgSearchResult } from '../memory/memory-kg-search.js';
import { cleanStoredString, wrapQuotedBlock } from '../utils/quoted-material.js';
import { agentRoles } from './endpoint-roles.js';
import { type OrgDef, OrgDefSchema, projectOrgsDir } from './types.js';

/** Select the coordinator (boss) role id using the same rule as org start. */
export function coordinatorRoleId(def: Pick<OrgDef, 'roles'> | undefined): string | undefined {
  if (!def?.roles?.length) return undefined;
  const sessionRoles = agentRoles(def.roles);
  if (!sessionRoles.length) return undefined;
  const boss =
    sessionRoles.find((r) => r.type === 'boss' || r.reports_to === null) ?? sessionRoles[0];
  return boss?.id;
}

/** Load and validate `<root>/.monomind/orgs/<name>.json` when it defines roles. */
export function loadOrgDefIfValid(root: string | undefined, name: string): OrgDef | undefined {
  if (!root || !name) return undefined;
  const defPath = join(projectOrgsDir(root), `${name}.json`);
  if (!existsSync(defPath)) return undefined;
  try {
    const raw = JSON.parse(readFileSync(defPath, 'utf8')) as { roles?: unknown };
    if (!Array.isArray(raw?.roles) || raw.roles.length === 0) return undefined;
    const parsed = OrgDefSchema.safeParse(raw);
    return parsed.success && parsed.data.roles.length > 0 ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/** Summarize a role's declared capabilities so readers can weigh its entries. */
export function describeRoleCapabilities(
  def: Pick<OrgDef, 'roles'> | undefined,
  roleId: string,
): string | undefined {
  if (!def?.roles?.length) return undefined;
  const role = def.roles.find((r) => r.id === roleId);
  if (!role) return 'unlisted role';
  const parts: string[] = [];
  if (coordinatorRoleId(def) === role.id) parts.push('coordinator');
  if (role.policy?.access === 'full') {
    parts.push('access: full', 'git: push');
    return parts.join(', ');
  }
  const git = role.policy?.git ?? 'read';
  parts.push(`git: ${git}`);
  const deny = new Set(role.policy?.denyTools ?? []);
  const allow = role.policy?.allowTools ? new Set(role.policy.allowTools) : undefined;
  const canUse = (t: string) => !deny.has(t) && (!allow || allow.has(t));
  if (!canUse('Bash')) parts.push('no shell');
  const noFileWrites =
    (!canUse('Write') && !canUse('Edit')) ||
    (Array.isArray(role.policy?.fileWrite) && role.policy.fileWrite.length === 0) ||
    (role.policy?.sandbox?.denyWrite?.includes('.') ?? false);
  if (noFileWrites) parts.push('no file writes');
  return parts.join(', ');
}

/** Format an entry's author label, appending role capabilities when known. */
export function formatRoleAuthor(author: string, def?: Pick<OrgDef, 'roles'>): string {
  const caps = describeRoleCapabilities(def, author);
  return caps ? `role: ${author} (${caps})` : `role: ${author}`;
}

/** Check whether a caller is authorized to write durable org knowledge.
 *  Returns a refusal message when denied, or null when allowed. */
export function checkOrgKnowledgeWriteRole(opts: {
  org: string;
  role?: string;
  bossRoleId?: string;
  root?: string;
  env?: NodeJS.ProcessEnv;
  requireRole?: boolean;
}): string | null {
  const env = opts.env ?? process.env;
  const envRole = env.MONOMIND_ORG_ROLE?.trim() || undefined;
  const envOrg = env.MONOMIND_ORG_NAME?.trim() || undefined;
  const roleProvided = opts.role !== undefined;
  const callerRole = opts.role !== undefined ? opts.role.trim() : envRole;

  if (!roleProvided && !envRole && !envOrg && !opts.requireRole) return null;
  if (envOrg && envOrg !== opts.org && !roleProvided) {
    return `refused: durable knowledge writes for org "${opts.org}" are restricted to its coordinator role.`;
  }

  const bossId =
    opts.bossRoleId?.trim() ||
    (opts.root ? coordinatorRoleId(loadOrgDefIfValid(opts.root, opts.org)) : undefined);

  if (!callerRole) {
    if (opts.requireRole || envOrg) {
      return `refused: durable knowledge writes for org "${opts.org}" are restricted to the coordinator role${bossId ? ` ("${bossId}")` : ''}.`;
    }
    return null;
  }

  if (!bossId) {
    if (opts.requireRole || envRole || envOrg) {
      return `refused: cannot verify coordinator role for org "${opts.org}".`;
    }
    return null;
  }

  if (callerRole !== bossId) {
    return `refused: only the coordinator role ("${bossId}") may write durable knowledge for org "${opts.org}".`;
  }
  return null;
}

function formatTripletLine(t: KgSearchResult['triplets'][number]): string {
  return `${t.source} —${t.relation}${t.qualifier ? `[${t.qualifier}]` : ''}→ ${t.target}${t.fact && t.fact !== `${t.source} ${t.relation} ${t.target}` ? ` (${t.fact})` : ''}${t.validTo === undefined ? '' : ` [closed ${new Date(t.validTo).toISOString()}]`}`;
}

function formatSeedLine(s: KgSearchResult['seeds'][number]): string {
  return `${s.name}: ${s.description}`;
}

export function authorOfMetadata(md: Record<string, unknown> | undefined): string | undefined {
  if (!md) return undefined;
  const raw = typeof md.author === 'string' ? md.author : typeof md.by === 'string' ? md.by : '';
  const trimmed = raw.trim();
  return trimmed || undefined;
}

type BridgeEntryReader = {
  bridgeGetEntry?: (opts: {
    key: string;
    namespace?: string;
    dbPath?: string;
  }) => Promise<{ found?: boolean; entry?: { metadata?: Record<string, unknown> } } | null>;
};

export async function lookupEntryAuthor(
  bridge: BridgeEntryReader,
  key: string,
  namespace: string,
  dbPath?: string,
): Promise<string | undefined> {
  try {
    const getEntry = bridge.bridgeGetEntry;
    if (typeof getEntry !== 'function') return undefined;
    const res = await getEntry({ key, namespace, dbPath });
    return res?.found ? authorOfMetadata(res.entry?.metadata) : undefined;
  } catch {
    return undefined;
  }
}

export interface FlatRecallHit {
  index: number;
  displayKey: string;
  content: string;
  author?: string;
}

export interface RuleRecallHit {
  content: string;
  author?: string;
}

interface AuthorGroup {
  author?: string;
  flat: string[];
  graph: string[];
  rules: string[];
}

const MAX_GRAPH_CHARS = 1024;

function graphLinesOf(
  graph: KgSearchResult | null | undefined,
  maxChars?: number,
): Array<{ line: string; author?: string }> {
  if (!graph) return [];
  const raw: Array<{ line: string; author?: string }> = [];
  if (graph.triplets?.length) {
    for (const t of graph.triplets) {
      raw.push({ line: formatTripletLine(t), author: t.author });
    }
  } else if (graph.seeds?.length && graph.seeds.every((s) => typeof s.description === 'string')) {
    for (const s of graph.seeds) {
      raw.push({ line: formatSeedLine(s), author: s.author });
    }
  } else if (graph.context) {
    raw.push({ line: graph.context });
  }

  if (maxChars === undefined) return raw;

  const bounded: Array<{ line: string; author?: string }> = [];
  let used = 0;
  for (const item of raw) {
    const sep = bounded.length ? 1 : 0;
    const remaining = maxChars - used - sep;
    if (remaining <= 0) break;
    const slice = item.line.slice(0, remaining);
    bounded.push({ line: slice, author: item.author });
    used += sep + slice.length;
  }
  return bounded;
}

function getGroup(groups: Map<string, AuthorGroup>, author?: string): AuthorGroup {
  const key = author ? `role:${author}` : '';
  let group = groups.get(key);
  if (!group) {
    group = { author, flat: [], graph: [], rules: [] };
    groups.set(key, group);
  }
  return group;
}

/** Format recalled org memories, graph facts, and rules grouped by author so
 *  each role's label sits outside its `<knowledge-data>` block. Unauthored
 *  entries stay in a plain `<knowledge-data>` block without a header line. */
export function formatOrgRecallBlocks(input: {
  flatHits: FlatRecallHit[];
  graph: KgSearchResult | null | undefined;
  ruleHits: RuleRecallHit[];
  def?: Pick<OrgDef, 'roles'>;
}): string[] {
  const groups = new Map<string, AuthorGroup>();

  for (const hit of input.flatHits) {
    const group = getGroup(groups, hit.author);
    group.flat.push(
      `${hit.index}. [${hit.displayKey}] ${cleanStoredString(hit.content.slice(0, 500))}`,
    );
  }

  for (const item of graphLinesOf(input.graph, MAX_GRAPH_CHARS)) {
    const group = getGroup(groups, item.author);
    group.graph.push(cleanStoredString(item.line));
  }

  for (const rule of input.ruleHits) {
    const group = getGroup(groups, rule.author);
    group.rules.push(`- ${cleanStoredString(rule.content.slice(0, 500))}`);
  }

  const blocks: string[] = [];
  for (const group of groups.values()) {
    const parts: string[] = [];
    if (group.flat.length) parts.push(group.flat.join('\n\n'));
    if (group.graph.length) parts.push(`Knowledge graph:\n${group.graph.join('\n')}`);
    if (group.rules.length) parts.push(`Org rules:\n${group.rules.join('\n')}`);
    if (!parts.length) continue;
    blocks.push(
      wrapQuotedBlock(
        parts.join('\n\n'),
        group.author ? { author: formatRoleAuthor(group.author, input.def) } : undefined,
      ),
    );
  }
  return blocks;
}

/** Format an org KG search result's context with author labels outside quoted
 *  blocks whenever any returned entry has a recorded author. Entries without
 *  authors keep the original plain context string. */
export function formatOrgGraphContext(
  graph: KgSearchResult | null | undefined,
  def?: Pick<OrgDef, 'roles'>,
): string {
  if (!graph?.context) return '';
  const lines = graphLinesOf(graph);
  if (!lines.some((l) => l.author)) return graph.context;
  const groups = new Map<string, { author?: string; lines: string[] }>();
  for (const item of lines) {
    const key = item.author ? `role:${item.author}` : '';
    let group = groups.get(key);
    if (!group) {
      group = { author: item.author, lines: [] };
      groups.set(key, group);
    }
    group.lines.push(cleanStoredString(item.line));
  }
  return [...groups.values()]
    .map((g) =>
      wrapQuotedBlock(
        g.lines.join('\n'),
        g.author ? { author: formatRoleAuthor(g.author, def) } : undefined,
      ),
    )
    .join('\n\n');
}
