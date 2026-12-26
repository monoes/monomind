/**
 * Graph engineering playbook improvement #7 — org templates.
 */

import { describe, expect, it } from 'vitest';
import { latestModel } from '../../packages/@monomind/cli/src/latest-models.js';
import { egressPolicyFindings } from '../../packages/@monomind/cli/src/orgrt/egress-proxy-presets.js';
import { roleRunSpec } from '../../packages/@monomind/cli/src/orgrt/role-run-spec.js';
import {
  buildFromTemplate,
  ORG_TEMPLATES,
} from '../../packages/@monomind/cli/src/orgrt/templates.js';
import { DEFAULT_MAX_TURNS_PER_MESSAGE } from '../../packages/@monomind/cli/src/orgrt/types.js';
import { checklistFindings } from '../../packages/@monomind/cli/src/orgrt/validate-checklist.js';
import { defaultClaudeModel } from '../../packages/@monomind/cli/src/orgrt/vercel-providers.js';

describe('kg-extraction template — multi-agent KG pipeline', () => {
  it('is registered in ORG_TEMPLATES', () => {
    expect(ORG_TEMPLATES['kg-extraction']).toBeTruthy();
  });

  it('builds a valid OrgDef with four roles', () => {
    const def = buildFromTemplate('kg-extraction', 'my-kg');
    expect(def).not.toBeNull();
    expect(def?.name).toBe('my-kg');
    expect(def?.roles).toHaveLength(4);
    expect(def?.goal).toContain('knowledge graph');
  });

  it('has exactly one boss (kg-lead) and three specialists reporting to it', () => {
    const def = buildFromTemplate('kg-extraction', 'my-kg')!;
    const boss = def.roles.find((r) => r.type === 'boss');
    expect(boss?.id).toBe('kg-lead');
    const specialists = def.roles.filter((r) => r.reports_to === 'kg-lead');
    expect(specialists.map((r) => r.id).sort()).toEqual([
      'entity-extractor',
      'ontology-validator',
      'relationship-resolver',
    ]);
  });

  it('honors a user-supplied goal', () => {
    const def = buildFromTemplate('kg-extraction', 'my-kg', 'Custom extraction goal');
    expect(def?.goal).toBe('Custom extraction goal');
  });
});

describe('advisor-orchestrator template — cost-efficient planner + workers', () => {
  it('is registered in ORG_TEMPLATES', () => {
    expect(ORG_TEMPLATES['advisor-orchestrator']).toBeTruthy();
  });

  it('builds a valid OrgDef with one advisor and two workers', () => {
    const def = buildFromTemplate('advisor-orchestrator', 'my-advisor');
    expect(def).not.toBeNull();
    expect(def?.roles).toHaveLength(3);
    const advisor = def?.roles.find((r) => r.id === 'advisor');
    expect(advisor?.type).toBe('boss');
    expect(advisor?.reports_to).toBeNull();
  });

  it('the advisor runs on the newest Opus (unpinned); workers are pinned to the fast model', () => {
    const def = buildFromTemplate('advisor-orchestrator', 'my-advisor')!;
    const advisor = def?.roles.find((r) => r.id === 'advisor')!;
    const worker = def?.roles.find((r) => r.id === 'worker-1')!;
    expect(advisor.adapter_config?.model).toBeUndefined();
    expect(roleRunSpec(def, advisor).model).toBe(latestModel('claude', 'opus'));
    expect(worker.adapter_config?.model).toBeTruthy();
    expect(worker.adapter_config?.model).not.toBe(roleRunSpec(def, advisor).model);
  });
});

describe('All templates — schema validity', () => {
  it('every registered template produces a schema-valid OrgDef', () => {
    for (const name of Object.keys(ORG_TEMPLATES)) {
      const def = buildFromTemplate(name, `test-${name}`);
      expect(def, `template "${name}" should build`).not.toBeNull();
      expect(def?.roles.length, `template "${name}" needs at least one role`).toBeGreaterThan(0);
    }
  });

  it('a role pins a model only when its template hints one; every other role resolves the newest default', () => {
    for (const [name, template] of Object.entries(ORG_TEMPLATES)) {
      const def = buildFromTemplate(name, `test-${name}`)!;
      for (const role of def.roles) {
        const hint = template.roles.find((r) => r.id === role.id)?.model;
        expect(role.adapter_config?.model, `${name}/${role.id}`).toBe(hint);
        const fallback =
          role.type === 'boss' ? latestModel('claude', 'opus') : defaultClaudeModel();
        expect(roleRunSpec(def, role).model, `${name}/${role.id}`).toBe(hint ?? fallback);
      }
    }
  });

  it('run_config fits the roster: every role can run at once, with a real token share each', () => {
    for (const name of Object.keys(ORG_TEMPLATES)) {
      const def = buildFromTemplate(name, `test-${name}`)!;
      expect(def.run_config.max_concurrent_agents, name).toBe(def.roles.length);
      expect(def.run_config.budget_tokens, name).toBe(def.roles.length * 1_000_000);
      const { errors, warnings } = checklistFindings(def);
      expect(errors, name).toEqual([]);
      expect(
        warnings.filter((w) => /#3 |#23/.test(w)),
        name,
      ).toEqual([]);
    }
  });

  it('sets explicit budgets, turn limits, self-contained boss briefs, open egress, and safe tool policies', () => {
    const DANGEROUS_AUTO_APPROVE = ['Bash', 'WebFetch', 'WebSearch'];
    const NON_SHELL_TEMPLATES = ['content-team', 'kg-extraction'];

    for (const name of Object.keys(ORG_TEMPLATES)) {
      const def = buildFromTemplate(name, `test-${name}`)!;
      // Explicit finite turn limit instead of the 100k fallback
      expect(def.run_config.max_turns_per_message, name).toBeLessThan(
        DEFAULT_MAX_TURNS_PER_MESSAGE,
      );
      expect(def.run_config.max_turns_per_message, name).toBeGreaterThanOrEqual(20);

      // Every role on default priced Claude runtime has an explicit USD budget and leaves egress open (no policy.network)
      for (const role of def.roles) {
        expect(role.budget_usd, `${name}/${role.id} budget_usd`).toBeGreaterThan(0);
        expect(
          role.policy?.network,
          `${name}/${role.id} must not set policy.network`,
        ).toBeUndefined();
        for (const tool of DANGEROUS_AUTO_APPROVE) {
          expect(
            role.policy?.autoApproveTools ?? [],
            `${name}/${role.id} must never autoApprove ${tool}`,
          ).not.toContain(tool);
        }
      }

      // Boss role requires self-contained task briefs (#8)
      const boss = def.roles.find((r) => r.type === 'boss')!;
      expect(boss.responsibilities.join('\n'), `${name} boss brief`).toMatch(/self-contained/i);

      // Egress remains open as in 2.36.0, so the open-egress warning still shows truthfully
      const egress = egressPolicyFindings(def);
      expect(egress.errors, `${name} egress errors`).toEqual([]);
      expect(egress.warnings.length, `${name} open-egress warning`).toBe(1);
      expect(egress.warnings[0], `${name} open-egress warning`).toContain('open network egress');

      const { errors, warnings } = checklistFindings(def);
      expect(errors, `${name} checklist errors`).toEqual([]);
      expect(
        warnings.filter((w) => /#4 |#8 /.test(w)),
        `${name} #4/#8 warnings`,
      ).toEqual([]);

      // Templates whose roles do not need shell or web tools have 0 checklist warnings
      if (NON_SHELL_TEMPLATES.includes(name)) {
        expect(warnings, `${name} checklist warnings`).toEqual([]);
      }
    }

    // Writing and review roles deny Bash; execution roles keep Bash gated (not denied, not auto-approved)
    const content = buildFromTemplate('content-team', 'c')!;
    expect(content.roles.find((r) => r.id === 'writer')?.policy?.denyTools).toContain('Bash');
    expect(content.roles.find((r) => r.id === 'reviewer')?.policy?.denyTools).toContain('Bash');

    const dev = buildFromTemplate('dev-team', 'd')!;
    const reviewer = dev.roles.find((r) => r.id === 'code-reviewer')!;
    expect(reviewer.policy?.denyTools).toContain('Bash');
    // Code reviewer duties must be followable without Bash (check attached evidence/logs; ask qa)
    expect(reviewer.responsibilities.join('\n')).not.toMatch(/verify claimed test results/i);
    expect(reviewer.responsibilities.join('\n')).toMatch(/evidence|logs/i);
    expect(reviewer.responsibilities.join('\n')).toMatch(/\bqa\b/i);
    expect(dev.roles.find((r) => r.id === 'tech-lead')?.policy?.denyTools).toContain('Bash');
    expect(dev.roles.find((r) => r.id === 'developer')?.policy?.denyTools ?? []).not.toContain(
      'Bash',
    );
    expect(dev.roles.find((r) => r.id === 'qa')?.policy?.denyTools ?? []).not.toContain('Bash');
  });
});
