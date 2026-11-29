// Readable community labels (#884): where a community's members live and the
// most connected symbol among them.

import { basename, posix } from 'node:path';
import { isTestPath } from '../../health/hotspot-utils.js';
import { isAnonymousClosure } from '../../storage/anonymous-closure.js';
import { type NodeLabel, SYMBOL_NODE_LABELS } from '../../types.js';

/** Smaller communities group nothing; the report counts them instead of listing them. */
export const MIN_LISTED_COMMUNITY_SIZE = 3;

const MAX_NAME_LENGTH = 48;

export interface LabelNode {
  label: string;
  name: string;
  filePath: string | null;
}

const isTest = (n: LabelNode): boolean => !!n.filePath && isTestPath(`/${n.filePath}`);
const isSymbol = (n: LabelNode): boolean =>
  SYMBOL_NODE_LABELS.has(n.label as NodeLabel) && !isAnonymousClosure(n);

/** The last two segments of the directory most members live in; '' for the root. */
function commonDirectory(members: LabelNode[]): string {
  const production = members.filter((n) => !isTest(n));
  const counts = new Map<string, number>();
  for (const { filePath } of production.length > 0 ? production : members) {
    if (!filePath) continue;
    const dir = posix.dirname(filePath);
    counts.set(dir, (counts.get(dir) ?? 0) + 1);
  }
  const [best] = [...counts].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
  return !best || best[0] === '.' ? '' : best[0].split('/').slice(-2).join('/');
}

/** `members` are ordered most connected first. */
function centralName(members: LabelNode[]): string {
  const chosen =
    members.find((n) => isSymbol(n) && !isTest(n)) ??
    members.find(isSymbol) ??
    members.find((n) => n.label === 'File') ??
    members[0];
  const name = chosen.label === 'File' ? basename(chosen.filePath ?? chosen.name) : chosen.name;
  return name.replace(/\s+/g, ' ').trim().slice(0, MAX_NAME_LENGTH);
}

/**
 * One unique label per community, `<directory>: <central symbol>`. Where two
 * would read the same, the smaller community carries its number.
 */
export function labelCommunities(
  memberships: Map<string, number>,
  nodes: Map<string, LabelNode>,
  degree: (nodeId: string) => number,
): Map<number, string> {
  const communities = new Map<number, string[]>();
  for (const [nodeId, id] of memberships) {
    const members = communities.get(id);
    if (members) members.push(nodeId);
    else communities.set(id, [nodeId]);
  }

  const labels = new Map<number, string>();
  const taken = new Set<string>();
  const bySize = [...communities].sort((a, b) => b[1].length - a[1].length || a[0] - b[0]);
  for (const [id, memberIds] of bySize) {
    const members = memberIds
      .sort((a, b) => degree(b) - degree(a) || (a < b ? -1 : 1))
      .flatMap((nodeId) => nodes.get(nodeId) ?? []);
    let label = `community-${id}`;
    if (members.length > 0) {
      const dir = commonDirectory(members);
      const name = centralName(members);
      label = dir ? `${dir}: ${name}` : name;
    }
    if (taken.has(label)) label = `${label} (${id})`;
    taken.add(label);
    labels.set(id, label);
  }
  return labels;
}
