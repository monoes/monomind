// packages/@monomind/cli/src/orgrt/validate-checklist.ts
/**
 * Org sections spec, section 7.3: the caveat checklist, as findings shared by
 * every path that saves or starts an org (`org validate`, `org run`/`serve`
 * start, reload, create, role edits, the dashboard).
 *
 * Mandatory constraints are errors; efficiency advice is a warning. Only the
 * checks whose capability exists today live here: the section-only items
 * (11-13, 15-18) activate when sections ship, and a deferred feature that is
 * configured fails with "not yet supported" rather than being ignored.
 * Each message names its checklist item (`#N`) and a remedy.
 */

import { resolveRoleCostTier } from './cost-tier.js';
import { completionIsObject } from './documents/completion-accessor.js';
import { sectionsDefinitionFindings } from './documents/definition.js';
import { BUDGET_REFUSED_RUN_CONFIG_KEYS } from './documents/section-budget-wire.js';
import { sectionsSurface } from './documents/surface.js';
import { outdatedModelWarnings, validateOrgModels } from './org-model-guard.js';
import { lookupConfiguredProvider } from './provider.js';
import { roleModel } from './role-model.js';
import { effectiveRoleRuntime, UNPRICED_RUNTIMES } from './runner-specs.js';
import { isSessionlessRole } from './sessionless-roles.js';
import { type OrgDef, OrgDefSchema, type ProviderConfig } from './types.js';
import { runDefectWarnings } from './validate-run-defects.js';
import { selectionWarnings } from './validate-selection.js';
import { isVercelModelPriced } from './vercel-runner.js';

type OrgRole = OrgDef['roles'][number];

export interface ChecklistFindings {
  errors: string[];
  warnings: string[];
}

/** Top-level features that are designed but not built. The runtime would
 *  ignore them silently, so configuring one is an error. */
const DEFERRED_TOP_LEVEL = ['sections', 'documents', 'loops', 'requires'];
const DEFERRED_RUN_CONFIG = ['budget_usd', 'budget_mode', 'experimental'];
/** Keys other components read through `.passthrough()` without a schema entry:
 *  mono-agent's display copies, and `max_run`, which `org serve` reads. */
const PASSTHROUGH_TOP_LEVEL = ['automations', 'autonomy'];
const PASSTHROUGH_RUN_CONFIG = ['max_run'];
/** The only deferred keys the sections surface relaxes (13.1.3, P3.1; `budget_usd` and
 *  `budget_mode` by P4.5), and only while `sectionsSurface(def).enabled`. */
const RELAXED_TOP_LEVEL = ['sections', 'documents', 'requires'];
/** `loops` was removed from the sections surface (off the surface it stays a deferred key): sections exchange
 *  work only through documents. */
const LOOPS_REMOVED =
  '"loops": removed — sections exchange work only through documents; express a revise cycle with a consumer reject (the runtime relays it to the producer) and cap it with sections.<name>.max_rework_rounds — delete "loops" and move any max_rounds to max_rework_rounds of the producing section';
const RELAXED_RUN_CONFIG = ['experimental', 'budget_usd', 'budget_mode'];

/** Tools that wait for an approval unless a role pre-approves or denies them
 *  (approvals.ts SENSITIVE_ACTIONS, minus org_complete). */
const GATED_TOOLS = ['Bash', 'WebFetch', 'WebSearch'];

/** The keys of the schema node behind a (possibly piped or wrapped) object. */
function schemaKeys(node: unknown, depth = 0): string[] | undefined {
  const n = node as { shape?: Record<string, unknown>; def?: Record<string, unknown> } | undefined;
  if (!n || depth > 8) return undefined;
  if (n.shape) return Object.keys(n.shape);
  for (const k of ['in', 'out', 'innerType', 'schema']) {
    const found = schemaKeys(n.def?.[k], depth + 1);
    if (found) return found;
  }
  return undefined;
}

const shape = (OrgDefSchema as unknown as { shape: Record<string, unknown> }).shape;
const KNOWN_TOP_LEVEL = new Set(Object.keys(shape));
const KNOWN_RUN_CONFIG = new Set(schemaKeys(shape.run_config) ?? []);

const isAgent = (r: OrgRole): boolean => !isSessionlessRole(r);
const prompt = (r: OrgRole): string => [r.title, ...(r.responsibilities ?? [])].join('\n');
const runtimeOf = (def: OrgDef, r: OrgRole): string =>
  effectiveRoleRuntime(r.runtime, (def as { runtime?: unknown }).runtime, r.provider?.kind);

/** True when `path` lies under one of the scope entries (a bare `*`/`**` covers all). */
function covered(path: string, scopes: string[]): boolean {
  return scopes.some((s) => {
    if (s === '*' || s === '**') return true;
    const base = s.split('*')[0].replace(/\/+$/, '');
    return base !== '' && (path === base || path.startsWith(`${base}/`));
  });
}

/** Absolute filesystem paths in prose. Only paths under a real root count; a
 *  duty that says `/popular/referrers` is naming an API route. */
const ABS_PATH =
  /(?:^|[\s`"'(])(\/(?:home|Users|var|tmp|srv|opt|etc|mnt|usr|root|data)(?:\/[\w.-]+)+)/g;
const WRITE_VERB = /\b(write|writes|create|creates|save|saves|append|appends|update|updates)\b/i;
const SHELL_WORK = /`\s*(gh|npm|npx|pnpm|git|curl|node|python3?|make|docker)\s[^`]*`|\bshell\b/i;
const ISO_DATE = /\b20\d{2}-\d{2}-\d{2}\b/;

interface ResolvedVercelTarget {
  vendor?: string;
  model?: string;
  baseUrl?: string;
}

/** Resolve the effective vendor, model, and baseUrl a vercel role will run on,
 *  following explicit provider > named adapter_config.provider and
 *  explicit adapter_config.model > cost tier > named-provider default > runtime default. */
function resolveVercelTarget(def: OrgDef, r: OrgRole, cwd?: string): ResolvedVercelTarget {
  let provider: ProviderConfig | undefined = r.provider;
  let providerDefault: string | undefined;
  if (!provider && r.adapter_config?.provider) {
    const entry = lookupConfiguredProvider(r.adapter_config.provider, cwd);
    if (entry) {
      providerDefault = entry.model;
      provider = entry.baseUrl
        ? { kind: 'base-url', baseUrl: entry.baseUrl }
        : entry.apiKey
          ? { kind: 'api-key' }
          : undefined;
    }
  }
  let tierModel: string | undefined;
  try {
    tierModel = resolveRoleCostTier({
      role: r,
      def,
      vendor: provider?.vendor,
    })?.model;
  } catch {
    /* invalid/missing tier is already reported by validateCostTiers */
  }
  let model: string | undefined;
  try {
    model = roleModel(r, {
      tierModel,
      providerDefault,
      provider,
      runtime: r.runtime ?? def.runtime,
      cwd,
    }).model;
  } catch {
    model = r.adapter_config?.model ?? tierModel ?? providerDefault;
  }
  return { vendor: provider?.vendor, model, baseUrl: provider?.baseUrl };
}

export function checklistFindings(def: OrgDef, opts?: { cwd?: string }): ChecklistFindings {
  const errors: string[] = [];
  const warnings: string[] = [];
  const raw = def as unknown as Record<string, unknown>;
  const rc = (def.run_config ?? {}) as Record<string, unknown>;
  const agents = def.roles.filter(isAgent);

  // Blocked models (Claude Fable, GPT Astra) are never assigned or routed.
  errors.push(...validateOrgModels(def));
  // A pinned model is never silently older than the newest of its family.
  warnings.push(...outdatedModelWarnings(def));

  // Deferred features: never silently ignored.
  const sectionsOn = sectionsSurface(raw).enabled;
  for (const k of DEFERRED_TOP_LEVEL)
    if (k in raw && !(sectionsOn && RELAXED_TOP_LEVEL.includes(k)))
      errors.push(
        k === 'loops' && sectionsOn
          ? LOOPS_REMOVED
          : `"${k}" is not yet supported (org sections are designed, not built) — remove it`,
      );
  for (const k of DEFERRED_RUN_CONFIG)
    if (k in rc && !(sectionsOn && RELAXED_RUN_CONFIG.includes(k)))
      errors.push(`run_config.${k} is not yet supported — remove it`);
  // A completion object ({mode, protocol}) belongs to a sections org alone.
  if (completionIsObject(rc) && !sectionsOn)
    errors.push(
      'run_config.completion as an object is only supported with a top-level "sections" — use "boss" or "dag"',
    );
  if (sectionsOn) {
    const found = sectionsDefinitionFindings(def);
    errors.push(...found.errors);
    warnings.push(...found.warnings);
  }
  // Unknown keys are ignored by the runtime: a typo changes nothing, quietly.
  for (const k of Object.keys(raw))
    if (
      !KNOWN_TOP_LEVEL.has(k) &&
      !DEFERRED_TOP_LEVEL.includes(k) &&
      !PASSTHROUGH_TOP_LEVEL.includes(k)
    )
      warnings.push(`unknown top-level key "${k}" is ignored by the runtime — check the spelling`);
  for (const k of Object.keys(rc))
    if (
      !KNOWN_RUN_CONFIG.has(k) &&
      !DEFERRED_RUN_CONFIG.includes(k) &&
      !PASSTHROUGH_RUN_CONFIG.includes(k) &&
      !(sectionsOn && BUDGET_REFUSED_RUN_CONFIG_KEYS.includes(k)) // refused by the budget findings instead
    )
      warnings.push(`unknown run_config.${k} is ignored by the runtime — check the spelling`);
  const cb = rc.circuit_breaker as { cooldown_ms?: number } | undefined;
  if (cb?.cooldown_ms !== undefined)
    warnings.push(
      'run_config.circuit_breaker.cooldown_ms has no effect — a tripped circuit breaker closes the role for the run; remove cooldown_ms',
    );

  for (const r of agents) {
    const text = prompt(r);
    const pol = r.policy;
    // #1 file scopes must cover the files a role's duties name.
    for (const duty of r.responsibilities ?? []) {
      const paths = [...duty.matchAll(ABS_PATH)].map((m) => m[1]);
      if (pol?.fileRead?.length)
        for (const p of paths)
          if (!covered(p, pol.fileRead))
            warnings.push(
              `#1 role "${r.id}": its duties name ${p}, outside its fileRead scope — add it, or the role cannot read it`,
            );
      if (pol?.fileWrite?.length && WRITE_VERB.test(duty))
        for (const p of paths)
          if (!covered(p, pol.fileWrite))
            warnings.push(
              `#1 role "${r.id}": its duties write ${p}, outside its fileWrite scope — add it, or the write is refused`,
            );
    }
    // #2 shell duties need Bash.
    const bashDenied =
      pol?.denyTools?.includes('Bash') || (pol?.allowTools && !pol.allowTools.includes('Bash'));
    if (bashDenied && SHELL_WORK.test(text))
      warnings.push(
        `#2 role "${r.id}": its duties name shell work but Bash is denied — allow Bash, or give it a workflow or tool that does the job`,
      );
    // #7 SendMessage is always denied.
    if (/\bSendMessage\b/.test(text))
      warnings.push(
        `#7 role "${r.id}": its text tells it to use SendMessage, which is always denied — org messaging is org_send`,
      );
    // #9 per-task detail belongs in the brief, not the stable prompt.
    if (ISO_DATE.test(text))
      warnings.push(
        `#9 role "${r.id}": its prompt carries a dated detail; changing the prompt starts a new cache prefix — put per-task detail in the task brief`,
      );
    // #10 (a role with no explicit model) is no finding: an unpinned role runs the newest model of its
    // runtime's default family when it runs (latest-models.ts), and a pin that goes stale is what
    // outdatedModelWarnings reports.
  }

  // #3 capacity: an idle worker keeps its slot, so the cap must cover the roster.
  const cap = rc.max_concurrent_agents as number | undefined;
  if (cap !== undefined && agents.length > cap)
    warnings.push(
      `#3 run_config.max_concurrent_agents is ${cap} but the org has ${agents.length} roles; roles past the cap wait for a slot (a finished worker keeps its slot) — raise it to ${agents.length}`,
    );

  // #4 budgets.
  const vercelTargets = new Map<string, ResolvedVercelTarget>();
  const vercelTargetOf = (r: OrgRole): ResolvedVercelTarget => {
    let target = vercelTargets.get(r.id);
    if (!target) {
      target = resolveVercelTarget(def, r, opts?.cwd);
      vercelTargets.set(r.id, target);
    }
    return target;
  };
  const isUnpricedRuntime = (r: OrgRole): boolean =>
    (UNPRICED_RUNTIMES as readonly string[]).includes(runtimeOf(def, r));
  const isUnpricedVercel = (r: OrgRole): boolean =>
    runtimeOf(def, r) === 'vercel' && !isVercelModelPriced(vercelTargetOf(r));
  const unpricedReason = (r: OrgRole): string => {
    const rt = runtimeOf(def, r);
    if (rt !== 'vercel') return `runtime "${rt}" reports no USD`;
    const target = vercelTargetOf(r);
    const vendor = target.vendor ?? (target.baseUrl ? 'openai-compatible' : 'openai');
    if (target.baseUrl) return `vercel (${vendor} with custom baseUrl) has no known USD price`;
    return target.model
      ? `vercel (${vendor}/${target.model}) has no known USD price`
      : `vercel vendor "${vendor}" has no known USD price`;
  };
  const unpriced = agents.filter((r) => isUnpricedRuntime(r) || isUnpricedVercel(r));
  const priced = agents.filter((r) => !unpriced.includes(r));
  for (const r of unpriced) {
    if (r.budget_usd !== undefined || r.policy?.maxUsd !== undefined) {
      const reason = unpricedReason(r);
      if (r.budget_tokens === undefined && r.policy?.maxTokens === undefined) {
        const msg = `#4 role "${r.id}": budget_usd cannot close this role (${reason}) and no explicit budget_tokens is set — set budget_tokens on the role or switch to a priced runtime/model`;
        if (isUnpricedRuntime(r)) errors.push(msg);
        else warnings.push(msg);
      } else {
        warnings.push(
          `#4 role "${r.id}": budget_usd cannot close this role (${reason}); its token cap is its only enforced limit`,
        );
      }
    }
  }
  const budgetWindow = rc.budget_window as { usd?: number; per?: string } | undefined;
  if (budgetWindow && unpriced.length > 0) {
    const names = unpriced.map((r) => `${r.id} (${runtimeOf(def, r)})`).join(', ');
    warnings.push(
      `#4 run_config.budget_window counts only reported USD, but these roles have no known USD price: ${names} — the rolling-window total is a lower bound and cannot stop spend from those roles`,
    );
  }
  if (
    priced.length > 0 &&
    !priced.some((r) => r.budget_usd !== undefined || r.policy?.maxUsd !== undefined)
  )
    warnings.push(
      '#4 no role has a USD ceiling (budget_usd); budget_tokens defaults to 1M on the uncached basis, which under-reports real spend — prefer budget_usd on priced roles',
    );

  // #5 and #14 approvals that nobody answers.
  const decider = (raw.autonomy as { level?: string } | undefined)?.level;
  const humanOnly = decider === undefined || decider === 'manual';
  if (humanOnly) {
    const waiting = agents
      .filter((r) => runtimeOf(def, r) === 'claude')
      .flatMap((r) => {
        const denied = new Set(r.policy?.denyTools ?? []);
        const auto = new Set(r.policy?.autoApproveTools ?? []);
        const allow = r.policy?.allowTools;
        const tools = GATED_TOOLS.filter(
          (t) => !denied.has(t) && !auto.has(t) && (!allow || allow.includes(t)),
        );
        return tools.length ? [`${r.id} (${tools.join(', ')})`] : [];
      });
    if (waiting.length) {
      warnings.push(
        `#5 these roles wait for a human approval on each distinct command and nothing resolves them unattended: ${waiting.join('; ')} — list safe classes in autoApproveTools, deny the tool, or set an autonomy decider`,
      );
      if (def.schedule !== null && def.schedule !== undefined)
        warnings.push(
          '#14 this org is scheduled, but those approvals can wait on a human who is not there; a cycle can sit until it is stopped — set an autonomy decider or autoApproveTools',
        );
    }
  }

  // #8 the boss must require self-contained briefs.
  const boss =
    def.roles.find((r) => r.type === 'boss') ?? def.roles.find((r) => r.reports_to == null);
  if (boss && isAgent(boss) && !/self-contained|brief/i.test(prompt(boss)))
    warnings.push(
      `#8 boss role "${boss.id}": its prompt does not require self-contained task briefs; workers resumed from a task session know nothing else`,
    );

  // #19 to #21 structure that the measured results say fits the work badly.
  warnings.push(...selectionWarnings(def, sectionsOn));
  // #22 to #24 defects that cost a real run before anything said so.
  warnings.push(...runDefectWarnings(def, agents));

  return { errors, warnings };
}

/** The checklist's errors for an unparsed definition (a dashboard import or
 *  create body). A body that does not parse is left to the schema's own
 *  error, so this returns nothing for it. */
export function checklistErrorsForRaw(raw: unknown): string[] {
  const parsed = OrgDefSchema.safeParse(raw);
  return parsed.success ? checklistFindings(parsed.data).errors : [];
}
