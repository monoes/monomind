/**
 * Offline regression for utility commands and single-word coincidence picks.
 *
 * Real everyday tasks ("add a dark mode toggle to the settings page",
 * "show current token balance on the billing page", ...) must not get a
 * confident utility slash command (/ts, /tokens, /monomind-status,
 * /mastermind:help, /mastermind:budget, /mastermind:graph-status,
 * /mastermind:loops, /mastermind:repeat) or a confident single-word coincidence
 * agent like github-modes / load-balancer.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { rankForTask } from '../../src/decision/picks.js';

const require = createRequire(import.meta.url);
const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '../../../../..');

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const buildSkillRegistry: any = require(join(REPO_ROOT, '.claude/helpers/build-skill-registry.cjs'));
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const jevCatalog: any = require(join(REPO_ROOT, '.claude/helpers/jev-catalog.cjs'));
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const pickRank: any = require(join(REPO_ROOT, '.claude/helpers/pick-rank.cjs'));

const UTILITY_COMMANDS = new Set([
  'ts',
  'tokens',
  'monomind-status',
  'mastermind:help',
  'mastermind:budget',
  'mastermind:graph-status',
  'mastermind:loops',
  'mastermind:repeat',
]);

describe('pick: never excludes utility commands from the skill catalog', () => {
  it('omits entries marked pick: never while keeping pick: low and ordinary entries', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pick-never-'));
    try {
      mkdirSync(join(dir, '.claude', 'commands'), { recursive: true });
      writeFileSync(
        join(dir, '.claude', 'commands', 'toggle-ui.md'),
        '---\nname: toggle-ui\ndescription: Toggle statusline panel mode\npick: never\n---\n\nBody\n',
      );
      writeFileSync(
        join(dir, '.claude', 'commands', 'admin-panel.md'),
        '---\nname: admin-panel\ndescription: Inspect admin state\npick: low\n---\n\nBody\n',
      );
      writeFileSync(
        join(dir, '.claude', 'commands', 'deploy-app.md'),
        '---\nname: deploy-app\ndescription: Deploy the application\n---\n\nBody\n',
      );
      const reg = buildSkillRegistry.build(dir, { user: false });
      const ids = reg.skills.map((s: { skill: string }) => s.skill);
      expect(ids).not.toContain('toggle-ui');
      expect(ids).toContain('admin-panel');
      expect(ids).toContain('deploy-app');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('excludes Monomind utility commands from the live repo skill catalog', () => {
    const reg = buildSkillRegistry.build(REPO_ROOT, { user: false });
    const ids = new Set(reg.skills.map((s: { skill: string }) => s.skill));
    for (const id of UTILITY_COMMANDS) {
      expect(ids.has(id), `utility command ${id} should not be in skill-registry`).toBe(false);
    }
  });
});

describe('offline monomind pick on real unrelated tasks', () => {
  const index = buildSkillRegistry.build(REPO_ROOT, { user: false });
  const skills = jevCatalog.loadSkillCatalog(REPO_ROOT, { index });
  const agents = jevCatalog.loadAgentCatalog(REPO_ROOT);

  const CASES: Array<{ task: string; forbiddenSkill?: string[]; forbiddenAgent?: string[] }> = [
    {
      task: 'add a dark mode toggle to the settings page',
      forbiddenSkill: ['ts'],
      forbiddenAgent: ['github-modes'],
    },
    {
      task: 'show current token balance on the billing page',
      forbiddenSkill: ['tokens', 'mastermind:budget', 'monomind-status'],
      forbiddenAgent: ['load-balancer'],
    },
    {
      task: 'switch between compact and full view in the table',
      forbiddenSkill: ['ts'],
    },
    {
      task: 'check the status of our payment webhook',
      forbiddenSkill: ['monomind-status'],
    },
    {
      task: 'help users reset their password',
      forbiddenSkill: ['mastermind:help'],
    },
    {
      task: 'fix the infinite loop in the pagination hook',
      forbiddenSkill: ['mastermind:loops'],
    },
    {
      task: 'repeat failed HTTP requests with exponential backoff',
      forbiddenSkill: ['mastermind:repeat'],
    },
    {
      task: 'add a budget tracker widget for monthly expenses',
      forbiddenSkill: ['mastermind:budget'],
    },
  ];

  for (const { task, forbiddenSkill = [], forbiddenAgent = [] } of CASES) {
    it(`does not confidently pick a utility command or stray match for "${task}"`, async () => {
      const r = await rankForTask(task, { agents, skills }, 5, { env: {} });
      if (r.skills.confident && r.skills.ranked[0]) {
        expect(UTILITY_COMMANDS.has(r.skills.ranked[0].id)).toBe(false);
        expect(forbiddenSkill).not.toContain(r.skills.ranked[0].id);
      }
      if (r.agents.confident && r.agents.ranked[0]) {
        expect(forbiddenAgent).not.toContain(r.agents.ranked[0].id);
      }
    });
  }

  it('damps single-term coincidence matches on multi-word tasks in pick-rank', () => {
    const items = [
      { id: 'github-modes', name: 'github-modes', description: 'Reference of GitHub workflow modes' },
      { id: 'workflow-helper', name: 'Workflow Helper', description: 'Maps user journeys and states' },
      { id: 'cro-specialist', name: 'CRO Specialist', description: 'Conversion optimization for pages' },
      { id: 'pricing-guide', name: 'Pricing Guide', description: 'Packaging and pricing page design' },
      { id: 'content-writer', name: 'Content Writer', description: 'Editorial planning and docs' },
    ];
    const ranked = pickRank.shortlist('add a dark mode toggle to the settings page', items, 3);
    const leader = pickRank.leads(
      ranked,
      pickRank.KEYWORD_GATE.agents.min,
      pickRank.KEYWORD_GATE.agents.lead,
    );
    expect(leader).toBeNull();
  });
});
