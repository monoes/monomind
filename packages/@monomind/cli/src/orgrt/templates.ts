// packages/@monomind/cli/src/orgrt/templates.ts
// Starter org configs for `monomind org create <name> --template <t>`.
// Each validates against OrgDefSchema; goal is a placeholder the user edits
// (or supplies via --goal).

import { latestModel } from '../latest-models.js';
import { isBlockedModel } from '../shared/model-guard.js';
import type { RuntimeKind } from './daemon.js';
import { UNPRICED_RUNTIMES } from './runner-specs.js';
import { type NetworkPolicyPreset, type OrgDef, OrgDefSchema } from './types.js';

export const DEFAULT_TEMPLATE_MAX_TURNS_PER_MESSAGE = 40;
export const DEFAULT_ROLE_BUDGET_TOKENS = 1_000_000;

export interface BuildTemplateOptions {
  /** Runtime to assign to every role; omit for the default Claude runtime. */
  runtime?: RuntimeKind;
}

// Per-role model hints keep scheduled-org economics sane: unpinned roles run on
// the org runtime default, resolved when the org runs (on Claude, the newest Opus
// for the boss since it synthesizes and decides, the newest Sonnet for executors);
// verification and mechanical roles are pinned to the newest Haiku known at
// creation — the dogfooded release-desk run showed review/QA roles spend a third
// of the tokens for checklist-shaped work. Only that hint is pinned (see
// buildFromTemplate): an unpinned role never runs an older model, and a pin that
// goes stale runs on the newest of its family (`org validate` says so).
const fastModel = (): string => latestModel('claude', 'haiku');

const NON_SHELL_DENY_TOOLS = ['Bash', 'WebFetch', 'WebSearch'] as const;
const WEB_DENY_TOOLS = ['WebFetch', 'WebSearch'] as const;

interface TemplateRole {
  id: string;
  title: string;
  type: string;
  reports_to: string | null;
  responsibilities: string[];
  model?: string;
  budget_usd: number;
  denyTools: readonly string[];
  networkPresets: readonly NetworkPolicyPreset[];
}
interface Template {
  goal: string;
  roles: TemplateRole[];
}

export const ORG_TEMPLATES: Record<string, Template> = {
  'content-team': {
    goal: 'Produce and publish high-quality content on a steady cadence',
    roles: [
      {
        id: 'editor-in-chief',
        title: 'Editor in Chief',
        type: 'boss',
        reports_to: null,
        budget_usd: 5,
        denyTools: NON_SHELL_DENY_TOOLS,
        networkPresets: ['provider'],
        responsibilities: [
          'Own the content calendar and quality bar',
          'Write self-contained task briefs so writers and reviewers have full context',
          'Assign pieces to the writer and route drafts to review',
          'Approve final drafts for publishing',
        ],
      },
      {
        id: 'writer',
        title: 'Staff Writer',
        type: 'specialist',
        reports_to: 'editor-in-chief',
        budget_usd: 3,
        denyTools: NON_SHELL_DENY_TOOLS,
        networkPresets: ['provider'],
        responsibilities: [
          'Draft articles from assigned briefs',
          'Incorporate review feedback',
          'Hand finished drafts to the reviewer',
        ],
      },
      {
        id: 'reviewer',
        title: 'Content Reviewer',
        type: 'reviewer',
        reports_to: 'editor-in-chief',
        model: fastModel(),
        budget_usd: 2,
        denyTools: NON_SHELL_DENY_TOOLS,
        networkPresets: ['provider'],
        responsibilities: [
          'Review drafts for accuracy, clarity, and tone',
          'Return actionable feedback to the writer',
          'Flag anything needing human judgment via ask_human',
        ],
      },
    ],
  },
  'dev-team': {
    goal: 'Deliver features and fixes from a continuously groomed backlog',
    roles: [
      {
        id: 'tech-lead',
        title: 'Tech Lead',
        type: 'boss',
        reports_to: null,
        budget_usd: 5,
        denyTools: NON_SHELL_DENY_TOOLS,
        networkPresets: ['provider'],
        responsibilities: [
          'Break the goal into concrete tasks and write self-contained task briefs for each assignee',
          'Arbitrate design questions',
          'Merge only work that passed review and tests',
        ],
      },
      {
        id: 'developer',
        title: 'Developer',
        type: 'specialist',
        reports_to: 'tech-lead',
        budget_usd: 5,
        denyTools: WEB_DENY_TOOLS,
        networkPresets: ['provider', 'npm', 'git-forge'],
        responsibilities: [
          'Implement assigned tasks with tests',
          'Keep changes small and focused',
          'Send diffs to the reviewer before reporting done',
        ],
      },
      {
        id: 'code-reviewer',
        title: 'Code Reviewer',
        type: 'reviewer',
        reports_to: 'tech-lead',
        budget_usd: 2,
        denyTools: NON_SHELL_DENY_TOOLS,
        networkPresets: ['provider'],
        responsibilities: [
          'Review diffs for correctness and maintainability',
          'Verify claimed test results',
          'Reject unverified work',
        ],
      },
      {
        id: 'qa',
        title: 'QA Engineer',
        type: 'specialist',
        reports_to: 'tech-lead',
        model: fastModel(),
        budget_usd: 2,
        denyTools: WEB_DENY_TOOLS,
        networkPresets: ['provider', 'npm'],
        responsibilities: [
          'Exercise delivered features end-to-end',
          'File precise reproduction steps for defects',
        ],
      },
    ],
  },
  'research-pod': {
    goal: 'Produce a recurring intelligence brief on a defined topic',
    roles: [
      {
        id: 'lead-analyst',
        title: 'Lead Analyst',
        type: 'boss',
        reports_to: null,
        budget_usd: 5,
        denyTools: NON_SHELL_DENY_TOOLS,
        networkPresets: ['provider'],
        responsibilities: [
          'Define research questions for each cycle and write self-contained task briefs',
          'Synthesize findings into the final brief',
          'Decide what merits deeper follow-up',
        ],
      },
      {
        id: 'researcher',
        title: 'Researcher',
        type: 'researcher',
        reports_to: 'lead-analyst',
        budget_usd: 3,
        denyTools: ['Bash'],
        networkPresets: ['provider'],
        responsibilities: [
          'Gather primary sources on assigned questions',
          'Separate observed facts from inference',
          'Deliver structured findings with citations',
        ],
      },
      {
        id: 'fact-checker',
        title: 'Fact Checker',
        type: 'reviewer',
        reports_to: 'lead-analyst',
        model: fastModel(),
        budget_usd: 2,
        denyTools: NON_SHELL_DENY_TOOLS,
        networkPresets: ['provider'],
        responsibilities: [
          'Verify claims in draft briefs against sources',
          'Flag unverifiable claims for removal or hedging',
        ],
      },
    ],
  },
  'kg-extraction': {
    goal: 'Extract a validated knowledge graph from source documents into the org memory',
    roles: [
      {
        id: 'kg-lead',
        title: 'KG Extraction Lead',
        type: 'boss',
        reports_to: null,
        budget_usd: 5,
        denyTools: NON_SHELL_DENY_TOOLS,
        networkPresets: ['provider'],
        responsibilities: [
          'Decompose source documents into extraction tasks with self-contained task briefs',
          'Dispatch chunks to the entity extractor',
          'Call org_learn with the final validated graph',
        ],
      },
      {
        id: 'entity-extractor',
        title: 'Entity Extractor',
        type: 'specialist',
        reports_to: 'kg-lead',
        budget_usd: 3,
        denyTools: NON_SHELL_DENY_TOOLS,
        networkPresets: ['provider'],
        responsibilities: [
          'Read assigned document chunks',
          'Extract entities with types and descriptions',
          'Hand raw entities to the relationship resolver',
        ],
      },
      {
        id: 'relationship-resolver',
        title: 'Relationship Resolver',
        type: 'specialist',
        reports_to: 'kg-lead',
        budget_usd: 3,
        denyTools: NON_SHELL_DENY_TOOLS,
        networkPresets: ['provider'],
        responsibilities: [
          'Receive extracted entities',
          'Resolve coreferences and deduplicate near-matches',
          'Emit typed source-relation-target edges',
        ],
      },
      {
        id: 'ontology-validator',
        title: 'Ontology Validator',
        type: 'reviewer',
        reports_to: 'kg-lead',
        model: fastModel(),
        budget_usd: 2,
        denyTools: NON_SHELL_DENY_TOOLS,
        networkPresets: ['provider'],
        responsibilities: [
          'Check extracted edges against the existing org glossary',
          'Reject contradictory or malformed triples',
          'Return clean graphs to the lead for org_learn',
        ],
      },
    ],
  },
  'advisor-orchestrator': {
    goal: 'Execute complex multi-step work with a frontier planner and fast workers',
    roles: [
      {
        id: 'advisor',
        title: 'Advisor (Planner)',
        type: 'boss',
        reports_to: null,
        budget_usd: 5,
        denyTools: NON_SHELL_DENY_TOOLS,
        networkPresets: ['provider'],
        responsibilities: [
          'Read the full task context and decompose it into self-contained task briefs',
          'Call org_plan_graph to propose the work graph in one shot',
          'Synthesize worker outputs and verify completeness',
        ],
      },
      {
        id: 'worker-1',
        title: 'Worker 1',
        type: 'specialist',
        reports_to: 'advisor',
        model: fastModel(),
        budget_usd: 2,
        denyTools: WEB_DENY_TOOLS,
        networkPresets: ['provider'],
        responsibilities: [
          'Execute assigned tasks',
          'Report results via org_send with a structured handoff',
          'Flag scope expansion for org_task_split',
        ],
      },
      {
        id: 'worker-2',
        title: 'Worker 2',
        type: 'specialist',
        reports_to: 'advisor',
        model: fastModel(),
        budget_usd: 2,
        denyTools: WEB_DENY_TOOLS,
        networkPresets: ['provider'],
        responsibilities: [
          'Execute assigned tasks',
          'Report results via org_send with a structured handoff',
          'Flag scope expansion for org_task_split',
        ],
      },
    ],
  },
};

export function buildFromTemplate(
  templateName: string,
  orgName: string,
  goal?: string,
  opts?: BuildTemplateOptions,
): OrgDef | null {
  const t = ORG_TEMPLATES[templateName];
  if (!t) return null;
  const effectiveRuntime: RuntimeKind = opts?.runtime ?? 'claude';
  const isUnpriced = (UNPRICED_RUNTIMES as readonly string[]).includes(effectiveRuntime);
  // Parse through the schema so a template can never produce an unrunnable config.
  return OrgDefSchema.parse({
    name: orgName,
    goal: goal ?? t.goal,
    status: 'stopped',
    schedule: null,
    run_config: {
      // Every role can run at once, and the budget is split evenly across roles, so a
      // role that browses or re-reads files needs a share of its own (`org validate` #3, #23).
      max_concurrent_agents: t.roles.length,
      budget_tokens: t.roles.length * DEFAULT_ROLE_BUDGET_TOKENS,
      memory_namespace: `org:${orgName}`,
      max_turns_per_message: DEFAULT_TEMPLATE_MAX_TURNS_PER_MESSAGE,
    },
    // Only a template's own model hint is pinned on Claude; non-Claude runtimes leave
    // adapter_config.model unset so each runtime's own default model applies.
    roles: t.roles.map(({ model, budget_usd, denyTools, networkPresets, ...r }) => ({
      ...r,
      ...(opts?.runtime ? { runtime: opts.runtime } : {}),
      ...(effectiveRuntime === 'claude' && model && !isBlockedModel(model)
        ? { adapter_config: { model } }
        : {}),
      ...(isUnpriced ? { budget_tokens: DEFAULT_ROLE_BUDGET_TOKENS } : { budget_usd }),
      policy: {
        denyTools: [...denyTools],
        network: { presets: [...networkPresets] },
      },
    })),
  });
}
