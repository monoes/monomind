/**
 * Doctor — the installed skill/command/agent listing against its budget.
 * Over it, Claude Code drops descriptions, so name the opt-in packs to remove,
 * least recently used first. Read-only.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { lastUseByName } from '../context/last-use.js';
import {
  AGENT_LISTING_BUDGET_CHARS,
  LISTING_BUDGET_CHARS,
  measureListing,
  packListingEntries,
} from '../init/listing-size.js';
import { installedPacks } from '../init/pack-install.js';
import { OPTIONAL_PACKS } from '../init/packs.js';
import type { HealthCheck } from './doctor-env-checks.js';

const NAME = 'Skill Listing';

export async function checkListingBudget(cwd: string): Promise<HealthCheck> {
  const claudeDir = path.join(cwd, '.claude');
  if (!fs.existsSync(claudeDir)) {
    return { name: NAME, status: 'pass', message: 'No .claude directory' };
  }
  const size = measureListing(claudeDir);
  let overListing = size.skillsAndCommandsChars - LISTING_BUDGET_CHARS;
  let overAgents = size.agents.chars - AGENT_LISTING_BUDGET_CHARS;
  const summary =
    `skills and commands ${size.skillsAndCommandsChars}/${LISTING_BUDGET_CHARS} chars, ` +
    `agents ${size.agents.chars}/${AGENT_LISTING_BUDGET_CHARS}`;
  if (overListing <= 0 && overAgents <= 0) return { name: NAME, status: 'pass', message: summary };

  const installed = installedPacks(cwd);
  const used = lastUseByName(cwd);
  const ranked = OPTIONAL_PACKS.filter((p) => installed.includes(p.name))
    .map((pack) => {
      const entries = packListingEntries(claudeDir, pack);
      const agents = entries.filter((e) => e.kind === 'agent').reduce((n, e) => n + e.chars, 0);
      return {
        name: pack.name,
        agents,
        listing: entries.reduce((n, e) => n + e.chars, 0) - agents,
        lastUsed: Math.max(0, ...entries.map((e) => used.get(e.name) ?? 0)),
      };
    })
    .sort((a, b) => a.lastUsed - b.lastUsed || b.listing + b.agents - (a.listing + a.agents));
  const remove: string[] = [];
  for (const pack of ranked) {
    if (!(overListing > 0 && pack.listing > 0) && !(overAgents > 0 && pack.agents > 0)) continue;
    overListing -= pack.listing;
    overAgents -= pack.agents;
    const when = pack.lastUsed
      ? `last used ${new Date(pack.lastUsed).toISOString().slice(0, 10)}`
      : 'no recorded use';
    remove.push(`${pack.name} (${when}, ${pack.listing + pack.agents} chars)`);
  }
  const still =
    overListing > 0 || overAgents > 0
      ? '; removing packs is not enough: core or your own skills, commands and agents remain over'
      : '';
  return {
    name: NAME,
    status: 'warn',
    message:
      `Over budget, so Claude Code drops descriptions: ${summary}` +
      (remove.length ? `. Remove, least recently used first: ${remove.join(', ')}` : '') +
      still,
    ...(remove.length
      ? { fix: `monomind packs remove ${remove.map((r) => r.split(' ')[0]).join(' ')}` }
      : {}),
  };
}
