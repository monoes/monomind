// packages/@monomind/cli/src/commands/org-observe-config.ts
//
// `monomind org validate | create` — org config validation and template
// scaffolding.

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { configuredVercelVendors, isVercelSdkAvailable } from '../orgrt/agent-exec-provider.js';
import { claudeCandidates } from '../orgrt/claude-sdk.js';
import type { RuntimeKind } from '../orgrt/daemon.js';
import {
  isKnownRuntime,
  locateBinary,
  RUNNER_SPECS,
  resolveBinary,
  resolveRuntimeAlias,
  runnerSpec,
} from '../orgrt/runner-registry.js';
import { resolveModel } from '../orgrt/session.js';
import { validateRoleSkillTools } from '../orgrt/skill-library.js';
import { buildFromTemplate, ORG_TEMPLATES } from '../orgrt/templates.js';
import { DEFAULT_MAX_TURNS_PER_MESSAGE, OrgDefSchema, projectOrgsDir } from '../orgrt/types.js';
import { checklistFindings } from '../orgrt/validate-checklist.js';
import { collectOrgValidation } from '../orgrt/validate-org.js';
import { output } from '../output.js';
import type { CommandContext, CommandResult } from '../types.js';
import { optionalDependencyPresent } from '../utils/optional-deps.js';
import { listOrgConfigFiles, validateOrgName } from './org-control.js';

const PREFERRED_FALLBACK_RUNTIMES: readonly RuntimeKind[] = [
  'codex',
  'opencode',
  'antigravity',
  'kimicode',
  'copilot',
  'grok',
  'qwen',
  'pi',
  'cline',
  'aider',
  'crush',
  'dsh',
  'kilo',
  'hermes',
];

function isClaudeInstalled(env: NodeJS.ProcessEnv): boolean {
  const home = env.HOME || homedir();
  try {
    const candidates = claudeCandidates(env, home, process.platform);
    if (candidates.some((c) => locateBinary(c.path, env) !== null)) return true;
  } catch {
    /* untrusted operator config — fall through to bundled SDK check */
  }
  return optionalDependencyPresent('@anthropic-ai/claude-agent-sdk', { env });
}

function isRuntimeInstalled(id: RuntimeKind, env: NodeJS.ProcessEnv): boolean {
  if (id === 'claude') return isClaudeInstalled(env);
  if (id === 'vercel') return isVercelSdkAvailable();
  const spec = runnerSpec(id);
  if (!spec) return false;
  const bin = resolveBinary(spec, env);
  return bin !== null && locateBinary(bin, env) !== null;
}

/** Pick an installed non-Claude runtime when Claude is not installed. */
export function detectDefaultOrgRuntime(
  env: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
): { runtime?: RuntimeKind; autoSelected: boolean } {
  if (isClaudeInstalled(env)) return { runtime: undefined, autoSelected: false };
  const ordered: RuntimeKind[] = [
    ...PREFERRED_FALLBACK_RUNTIMES,
    ...RUNNER_SPECS.map((s) => s.id).filter(
      (id) =>
        id !== 'claude' &&
        id !== 'vercel' &&
        id !== 'acp' &&
        !PREFERRED_FALLBACK_RUNTIMES.includes(id),
    ),
  ];
  for (const id of ordered) {
    const spec = runnerSpec(id);
    if (!spec || spec.executionUnsupportedReason) continue;
    const bin = resolveBinary(spec, env);
    if (bin && locateBinary(bin, env)) return { runtime: id, autoSelected: true };
  }
  if (isVercelSdkAvailable() && configuredVercelVendors(env, cwd).length > 0) {
    return { runtime: 'vercel', autoSelected: true };
  }
  return { runtime: undefined, autoSelected: false };
}

const log = (text: string): void => {
  console.log(text);
};

/** Validate org config(s) against OrgDefSchema — the exact parse `org run`/`org serve`
 * perform — plus the structural invariants the runtime assumes but the schema can't
 * express (single root role, resolvable reports_to, unique ids, parseable schedule). */
export const validateAction = async (ctx: CommandContext): Promise<CommandResult> => {
  const orgsDir = projectOrgsDir(ctx.cwd || process.cwd());
  let files: string[];
  if (ctx.args[0]) {
    const validated = validateOrgName(ctx.args[0]);
    if (!validated.ok) return validated.result;
    files = [`${validated.name}.json`];
  } else {
    if (!existsSync(orgsDir))
      return {
        success: false,
        message: 'no orgs directory — create an org first with /mastermind:createorg',
      };
    files = listOrgConfigFiles(orgsDir);
    if (!files.length) return { success: false, message: 'no org configs found' };
  }
  let failed = 0;
  for (const f of files) {
    const stem = f.replace(/\.json$/, '');
    const path = join(orgsDir, f);
    const errors: string[] = [];
    const warnings: string[] = [];
    if (!existsSync(path)) {
      log(output.error(`${stem}: not found (${path})`));
      failed++;
      continue;
    }
    try {
      const rawText = readFileSync(path, 'utf8');
      const rawJson = JSON.parse(rawText);
      const cwd = ctx.cwd || process.cwd();
      const result = collectOrgValidation(cwd, stem, rawJson);
      for (const n of result.notes) log(output.info(`${stem}: ${n}`));
      errors.push(...result.errors);
      warnings.push(...result.warnings);
      if (result.def) {
        const skillToolWarnings = await Promise.all(
          result.def.roles.map((r) => validateRoleSkillTools(r, cwd)),
        );
        warnings.push(...skillToolWarnings.flat());
      }
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
    for (const w of warnings) log(output.warning(`${stem}: ${w}`));
    if (errors.length) {
      failed++;
      for (const e of errors) log(output.error(`${stem}: ${e}`));
    } else {
      log(
        output.success(
          `${stem}: valid${warnings.length ? ` (${warnings.length} warning(s))` : ''}`,
        ),
      );
    }
  }
  return failed
    ? { success: false, message: `${failed} of ${files.length} org config(s) failed validation` }
    : { success: true, message: `${files.length} org config(s) valid` };
};

/** `org create <name> --template <t> [--goal g] [--schedule s] [--runtime r]` — scaffold a config from a template. */
export const createAction = async (ctx: CommandContext, name: string): Promise<CommandResult> => {
  const templateName = typeof ctx.flags.template === 'string' ? ctx.flags.template : '';
  if (!templateName) {
    log(output.info(`Available templates: ${Object.keys(ORG_TEMPLATES).join(', ')}`));
    return {
      success: false,
      message:
        'usage: monomind org create <name> --template <template> [--goal "..."] [--schedule 30m] [--runtime <id>]',
    };
  }
  let chosenRuntime: RuntimeKind | undefined;
  let explicitRuntime = false;
  let autoSelectedRuntime = false;
  if (ctx.flags.runtime !== undefined) {
    const rawRuntime = typeof ctx.flags.runtime === 'string' ? ctx.flags.runtime.trim() : '';
    const resolved = rawRuntime ? resolveRuntimeAlias(rawRuntime) : '';
    if (!resolved || !isKnownRuntime(resolved)) {
      const known = RUNNER_SPECS.map((s) => s.id).join(', ');
      log(output.error(`Unknown runtime "${rawRuntime}" — available: ${known}`));
      return { success: false, message: 'unknown runtime' };
    }
    chosenRuntime = resolved as RuntimeKind;
    explicitRuntime = true;
  } else {
    const detected = detectDefaultOrgRuntime(process.env, ctx.cwd);
    chosenRuntime = detected.runtime;
    autoSelectedRuntime = detected.autoSelected;
  }
  const def = buildFromTemplate(
    templateName,
    name,
    typeof ctx.flags.goal === 'string' ? ctx.flags.goal : undefined,
    chosenRuntime ? { runtime: chosenRuntime } : undefined,
  );
  if (!def) {
    log(
      output.error(
        `Unknown template "${templateName}" — available: ${Object.keys(ORG_TEMPLATES).join(', ')}`,
      ),
    );
    return { success: false, message: 'unknown template' };
  }
  if (typeof ctx.flags.schedule === 'string') def.schedule = ctx.flags.schedule;
  const file = join(projectOrgsDir(ctx.cwd), `${name}.json`);
  if (existsSync(file) && ctx.flags.force !== true) {
    log(output.error(`Org "${name}" already exists — pass --force to overwrite.`));
    return { success: false, message: 'org exists' };
  }
  OrgDefSchema.parse(def); // templates must always produce a runnable config
  // Org sections spec 7.3: the saved definition gets the same checklist as
  // `org validate`. A template never configures a deferred feature, so an
  // error here is a template bug and nothing is written; advice is shown.
  const checklist = checklistFindings(def, { cwd: ctx.cwd });
  for (const e of checklist.errors) log(output.error(`${name}: ${e}`));
  if (checklist.errors.length)
    return { success: false, message: 'template fails the org checklist' };
  for (const w of checklist.warnings) log(output.warning(`${name}: ${w}`));

  // Per-role model — the single most consequential setting the template picked on
  // the user's behalf. Mirror resolveModel() (same helper `org run`'s cost estimate
  // uses) so a role relying on its runtime/vendor default isn't mislabeled here.
  const modelRows = def.roles.map((r) => {
    const explicit = r.adapter_config?.model;
    const rt = r.runtime ?? def.runtime ?? 'claude';
    const resolved = explicit ?? resolveModel(r, r.runtime ?? def.runtime, r.provider?.vendor);
    return {
      id: r.id,
      runtime: rt,
      model: resolved !== undefined ? String(resolved) : undefined,
      explicit: !!explicit,
    };
  });
  const printModels = (): void => {
    log(output.bold('  Models:'));
    for (const r of modelRows) {
      const label = r.model ? `${r.model}${r.explicit ? '' : '  (default)'}` : 'runtime default';
      log(`    ${r.id.padEnd(20)} ${r.runtime.padEnd(12)} ${label}`);
    }
  };

  if (ctx.interactive && ctx.flags.yes !== true) {
    log(
      output.bold(
        `\nAbout to create org "${name}" from template "${templateName}" (${def.roles.length} roles):`,
      ),
    );
    if (autoSelectedRuntime && chosenRuntime) {
      log(
        output.info(
          `  Claude CLI not found; using installed runtime "${chosenRuntime}" (pass --runtime <id> to choose another).`,
        ),
      );
    }
    printModels();
    const { confirm } = await import('../prompt.js');
    const proceed = await confirm({ message: 'Create this org?', default: true });
    if (!proceed) {
      log(
        output.info(
          'Cancelled — no file written. Adjust --template/--goal, or edit the template, then retry (pass --yes to skip this prompt).',
        ),
      );
      return { success: false, message: 'cancelled by user' };
    }
  }

  const { mkdirSync } = await import('node:fs');
  mkdirSync(projectOrgsDir(ctx.cwd), { recursive: true });
  writeFileSync(file, `${JSON.stringify(def, null, 2)}\n`, 'utf8');
  log(
    output.success(
      `Org "${name}" created from template "${templateName}" (${def.roles.length} roles).`,
    ),
  );
  if (autoSelectedRuntime && chosenRuntime) {
    log(
      output.info(
        `  Claude CLI not found; using installed runtime "${chosenRuntime}" (pass --runtime <id> to choose another).`,
      ),
    );
  } else if (explicitRuntime && chosenRuntime && !isRuntimeInstalled(chosenRuntime, process.env)) {
    const spec = runnerSpec(chosenRuntime);
    if (spec) {
      const login = spec.loginHint ? ` (then log in: ${spec.loginHint})` : '';
      log(
        output.warning(
          `  Runtime "${chosenRuntime}" does not appear to be installed — install with: ${spec.installHint}${login}`,
        ),
      );
    }
  }
  // #502: the human creating an org is its operator — sign it, from the
  // bytes just written. A role's own process tree never signs.
  const { roleContextMarker, signOrgDef } = await import('../orgrt/org-signature.js');
  if (roleContextMarker()) {
    log(
      output.warning(
        `  Not signed (org role context) — the operator must run: monomind org sign ${name}`,
      ),
    );
  } else {
    signOrgDef(ctx.cwd, name, JSON.parse(readFileSync(file, 'utf8')));
    log(
      output.info(
        `  Signed as the operator. After editing its policy or roles, re-sign: monomind org sign ${name}`,
      ),
    );
  }
  const usdTotal = def.roles.reduce((sum, r) => sum + (r.budget_usd ?? 0), 0);
  const budgetText =
    usdTotal > 0
      ? `$${usdTotal} USD across ${def.roles.length} roles (${def.run_config.budget_tokens.toLocaleString('en-US')} tokens)`
      : `${def.run_config.budget_tokens.toLocaleString('en-US')} tokens`;
  const turnNote =
    def.run_config.max_turns_per_message >= DEFAULT_MAX_TURNS_PER_MESSAGE
      ? ' (effectively unlimited by default)'
      : '';
  log(
    output.info(
      `  Budget: ${budgetText} · Turn limit: ${def.run_config.max_turns_per_message} per message${turnNote}.`,
    ),
  );
  if (!ctx.interactive || ctx.flags.yes === true) printModels();
  log(
    output.info(
      `  Edit the goal in ${file} (re-sign with \`monomind org sign ${name}\` after policy/role edits), then: monomind org run ${name}`,
    ),
  );
  return { success: true };
};
