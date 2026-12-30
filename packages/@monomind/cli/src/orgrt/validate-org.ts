// packages/@monomind/cli/src/orgrt/validate-org.ts
//
// Full org definition validation shared by `org validate` and `org run --dry-run`.

import { resolveOrgDefBlueprints } from '../catalog/blueprints.js';
import { fullAccessTaintFindings } from './access-taint.js';
import { accessValidationFindings } from './access-validate.js';
import { validateCostTiers } from './cost-tier.js';
import { egressPolicyFindings } from './egress-proxy-presets.js';
import { validateLoadouts } from './loadouts.js';
import { checkOrgStructure } from './migrate.js';
import { forbiddenKeyPath } from './org-signature.js';
import { scopeEntryFindings } from './policy-scopes.js';
import { expandOrgPolicyPathVars, promptVarsFor, unknownPromptVarErrors } from './prompt-vars.js';
import { gitEnforcementFindings } from './role-sandbox.js';
import { validateRoleSkills } from './skill-library.js';
import { type OrgDef, OrgDefSchema } from './types.js';
import { checklistFindings } from './validate-checklist.js';

export interface OrgValidationResult {
  def?: OrgDef;
  blueprintErrors: string[];
  notes: string[];
  warnings: string[];
  errors: string[];
}

/** Validate a parsed org JSON object against OrgDefSchema and all structural,
 *  policy, security, skill, egress, and checklist checks. */
export function collectOrgValidation(
  cwd: string,
  stem: string,
  rawJson: unknown,
): OrgValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const notes: string[] = [];
  let blueprintErrors: string[] = [];
  let def: OrgDef | undefined;

  try {
    const rawObj = rawJson as { roles?: { id?: unknown; policy?: unknown }[] };
    // The loader refuses such a key, and the schema parse below drops `__proto__`.
    const forbidden = forbiddenKeyPath(rawJson);
    if (forbidden !== undefined)
      errors.push(`forbidden key ${JSON.stringify(forbidden)} — remove it from the org definition`);
    const parsedDef = OrgDefSchema.parse(rawObj);
    const bp = resolveOrgDefBlueprints(parsedDef, cwd);
    def = bp.def;
    blueprintErrors = bp.errors;
    errors.push(...bp.errors);
    notes.push(...bp.notes);

    errors.push(...checkOrgStructure(def));

    const accessFindings = accessValidationFindings(
      def,
      rawObj.roles as { id?: unknown; policy?: Record<string, unknown> }[] | undefined,
    );
    errors.push(...accessFindings.errors);
    warnings.push(...accessFindings.warnings);

    const taintFindings = fullAccessTaintFindings(def);
    errors.push(...taintFindings.errors);
    warnings.push(...taintFindings.warnings);

    errors.push(...validateCostTiers(def));
    errors.push(...unknownPromptVarErrors(def));

    const loadoutFindings = validateLoadouts(def, cwd);
    errors.push(...loadoutFindings.errors);
    warnings.push(...loadoutFindings.warnings);

    errors.push(...def.roles.flatMap((r) => validateRoleSkills(r, cwd)));

    const gitFindings = gitEnforcementFindings(def);
    errors.push(...gitFindings.errors);
    warnings.push(...gitFindings.warnings);

    const egressFindings = egressPolicyFindings(def);
    errors.push(...egressFindings.errors);
    warnings.push(...egressFindings.warnings);

    const scopeFindings = scopeEntryFindings(
      expandOrgPolicyPathVars(def, promptVarsFor(cwd)).roles,
    );
    errors.push(...scopeFindings.errors);
    warnings.push(...scopeFindings.warnings);

    const checklist = checklistFindings(def, { cwd });
    errors.push(...checklist.errors);
    warnings.push(...checklist.warnings);

    if (def.name !== stem) {
      warnings.push(
        `def.name "${def.name}" differs from filename — the runtime addresses this org as "${stem}"`,
      );
    }
  } catch (err) {
    errors.push(err instanceof Error ? err.message : String(err));
  }

  return { def, blueprintErrors, notes, warnings, errors };
}
