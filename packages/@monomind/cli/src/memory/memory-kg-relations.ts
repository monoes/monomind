/**
 * Memory Knowledge Graph — the relation vocabulary (#906). Free-form relation
 * labels split one fact into "uses", "utilizes" and "use". Strict synonyms are
 * stored under one name.
 *
 * The table lists only rewordings that keep the direction and the meaning, so
 * it never maps an inverse ("used_by"), a negation ("does_not_use") or a
 * narrower relation. Anything not listed is kept as written.
 */

import { normalizeName } from './memory-kg-model.js';

const VOCABULARY: Record<string, string> = {
  uses: 'use using utilizes utilize utilises utilise makes_use_of',
  depends_on: 'depend_on depends depends_upon dependent_on is_dependent_on requires require',
  calls: 'call invokes invoke',
  contains: 'contain includes include consists_of',
  part_of: 'is_part_of component_of is_component_of',
  implements: 'implement',
  extends: 'extend inherits_from subclass_of is_subclass_of',
  produces: 'produce generates generate',
  causes: 'cause leads_to results_in',
  fixes: 'fix',
  fixed_by: 'is_fixed_by',
  owns: 'own is_owner_of',
  owned_by: 'is_owned_by',
  replaces: 'replace',
  related_to: 'relates_to related is_related_to associated_with is_associated_with',
  runs_on: 'run_on running_on is_running_on',
  is_a: 'is_an instance_of is_instance_of',
};

const SYNONYMS = new Map(
  Object.entries(VOCABULARY).flatMap(([name, others]) =>
    others.split(' ').map((other): [string, string] => [other, name]),
  ),
);

/** The name a relation is stored and compared under: one spelling (lower
 *  snake_case) and, for a listed synonym, the vocabulary's word. */
export function canonicalRelation(relation: string): string {
  const label = normalizeName(
    String(relation)
      .trim()
      .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
      .replace(/[\s-]+/g, '_'),
  );
  return SYNONYMS.get(label) ?? label;
}

/** Relations whose subject can hold one value at a time (#905), by canonical
 *  name. Deliberately short: a wrong entry silently closes a true fact, a
 *  missing one only leaves the conflict flagged for the caller. "uses",
 *  "owns" and "primary_key" are absent because one subject has several. A
 *  caller opts out per edge with `singleValued: false`. */
const SINGLE_VALUED = new Set([
  'version',
  'has_version',
  'current_version',
  'latest_version',
  'default_version',
  'status',
  'has_status',
  'current_status',
  'primary_database',
  'default_database',
  'current_database',
  'primary_language',
  'default_language',
  'default_branch',
  'primary_owner',
  'current_owner',
]);

/** Whether `relation` is one a subject has a single current value of. */
export function isDefaultSingleRelation(relation: string): boolean {
  return SINGLE_VALUED.has(canonicalRelation(relation));
}
