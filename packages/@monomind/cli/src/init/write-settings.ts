/**
 * Claude Code settings.json writer, merging monomind's hooks into existing ones.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { backup } from '../platform-adapters/mutation.js';
import { atomicWriteFile } from './fs-helpers.js';
import { OBSOLETE_HELPER_NAMES } from './helpers-generator.js';
import { hookKey } from './hook-identity.js';
import { removeRetiredMonomindHooks } from './hook-settings.js';
import { generateSettingsJson } from './settings-generator.js';
import { MAX_EXEC_FILE_BYTES } from './shared.js';
import type { InitOptions, InitResult } from './types.js';

/** A single hook command entry inside a hook group's `hooks` array. */
interface HookEntry {
  command?: string;
  [key: string]: unknown;
}

/** A hook group as it appears in settings.json's `hooks.<EventType>` arrays. */
interface HookGroup {
  matcher?: string;
  hooks?: HookEntry[];
  [key: string]: unknown;
}

/**
 * Write settings.json
 */
export async function writeSettings(
  targetDir: string,
  options: InitOptions,
  result: InitResult,
): Promise<void> {
  const settingsPath = path.join(targetDir, '.claude', 'settings.json');

  // `--if-missing`: never merge into an existing settings.json — not even the
  // hook/env/permission backfill below, which normally runs without --force.
  if (options.ifMissing && fs.existsSync(settingsPath)) {
    result.skipped.push('.claude/settings.json');
    return;
  }

  const generated = JSON.parse(generateSettingsJson(options));

  if (fs.existsSync(settingsPath)) {
    // An existing file init cannot read or merge is the user's: keep it as it
    // is and say so, never replace it with generated defaults.
    if (fs.statSync(settingsPath).size > MAX_EXEC_FILE_BYTES) {
      warn(result, SETTINGS_TOO_LARGE);
      result.skipped.push('.claude/settings.json');
      return;
    }
    // Merge hooks/env/permissions into existing settings instead of skipping
    try {
      const existing = readSettingsObject(settingsPath);
      let merged = false;

      // Drop monomind hooks that run a retired hook-handler.cjs subcommand
      // (post-bash): with or without --force, they only cost a process spawn.
      if (existing.hooks && typeof existing.hooks === 'object' && !Array.isArray(existing.hooks)) {
        const retired = removeRetiredMonomindHooks(existing.hooks);
        if (retired.removed.length > 0) {
          existing.hooks = retired.hooks;
          merged = true;
        }
      }

      // Merge hooks (the critical missing piece — #1484).
      // `--force` must still refresh monomind's own hook entries (that's the
      // point of --force), but blindly overwriting with `generated` below
      // silently deleted any hook registration the generator doesn't itself
      // produce — hand-added custom hooks (this repo's own settings.json
      // dogfoods several: event-logger.cjs, loop-tracker.cjs,
      // mastermind-activate.cjs, control-stop.cjs) vanished from
      // settings.json on every `init --force` with no warning. Non-force
      // behavior (backfill only when hooks are completely absent) is
      // unchanged.
      if (options.force && generated.hooks) {
        // mergeHooksPreservingUnknown matches by exact command string (see its
        // own docstring): a hook this product renamed looks "unknown" to it —
        // not present in the newly generated commands — and gets preserved
        // rather than replaced, duplicating the hook under its old, now-dead
        // command forever. Strip known-obsolete commands first so --force
        // actually retires them instead of running them alongside the new one.
        existing.hooks = mergeHooksPreservingUnknown(
          stripSupersededHookCommands(stripObsoleteHookCommands(existing.hooks), generated.hooks),
          generated.hooks,
        );
        merged = true;
      } else if (generated.hooks && !existing.hooks) {
        existing.hooks = generated.hooks;
        merged = true;
      }

      // Merge env vars (MONOMIND_* env, etc.): add the ones the file lacks; a
      // value the user set (e.g. MONOMIND_HOOK_QUIET=0) is kept, unless a flag
      // passed on this run asks for it (--agent-teams).
      if (generated.env) {
        existing.env = {
          ...generated.env,
          ...(existing.env || {}),
          ...(options.agentTeams ? { CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: '1' } : {}),
        };
        merged = true;
      }

      // Merge permissions: append the monomind allow and deny rules the file
      // lacks, after the user's own (never removed or reordered).
      for (const key of ['allow', 'deny'] as const) {
        if (!generated.permissions?.[key]) continue;
        const perms = existing.permissions ?? {};
        const existingRules = perms[key] ?? [];
        if (typeof perms !== 'object' || Array.isArray(perms) || !Array.isArray(existingRules)) {
          warn(
            result,
            `.claude/settings.json: \`permissions.${key}\` is not a list; monomind ${key} rules not added`,
          );
          continue;
        }
        const newRules = generated.permissions[key].filter(
          (r: string) => !existingRules.includes(r),
        );
        if (newRules.length > 0) {
          existing.permissions = { ...perms, [key]: [...existingRules, ...newRules] };
          merged = true;
        }
      }

      // Only a real change is written, and reported as what it was.
      const before = readSettingsObject(settingsPath);
      if (merged && JSON.stringify(existing) !== JSON.stringify(before)) {
        atomicWriteFile(settingsPath, `${JSON.stringify(existing, null, 2)}\n`);
        const what =
          JSON.stringify(existing.hooks) === JSON.stringify(before.hooks) ? 'settings' : 'hooks';
        result.created.files.push(`.claude/settings.json (merged ${what})`);
      } else {
        result.skipped.push('.claude/settings.json');
      }
    } catch (e) {
      warn(result, keepUnmergedSettings(settingsPath, targetDir, e));
      result.skipped.push('.claude/settings.json');
    }
    return;
  }

  atomicWriteFile(settingsPath, `${JSON.stringify(generated, null, 2)}\n`);
  result.created.files.push('.claude/settings.json');
}

/** Warning for an existing settings.json too large to read: it is left as it is. */
export const SETTINGS_TOO_LARGE =
  '.claude/settings.json: larger than 10 MB; left as it is, nothing merged';

/** Parse an existing settings.json, throwing unless it is a JSON object. */
export function readSettingsObject(settingsPath: string): Record<string, any> {
  const parsed = JSON.parse(fs.readFileSync(settingsPath, 'utf-8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
    throw new Error('not a JSON object');
  return parsed;
}

/**
 * Not valid JSON, or a shape the merge cannot handle: keep the user's file,
 * back it up, and return the warning that says so.
 */
export function keepUnmergedSettings(
  settingsPath: string,
  targetDir: string,
  error: unknown,
  backupDir?: string,
): string {
  const copy = backup(settingsPath, targetDir, false, backupDir);
  return `.claude/settings.json: could not be merged (${error instanceof Error ? error.message : String(error)}); left as it is${copy ? `, backup at ${path.relative(targetDir, copy)}` : ''}`;
}

function warn(result: InitResult, message: string): void {
  (result.warnings ??= []).push(message);
}

/** A hook entry's command, or undefined for one without (e.g. `type: "prompt"`). */
function commandOf(h: HookEntry): string | undefined {
  return typeof h?.command === 'string' ? h.command : undefined;
}

/**
 * Drop hook entries whose command references a helper this product has
 * renamed (OBSOLETE_HELPER_NAMES) — run only under --force, right before
 * mergeHooksPreservingUnknown, so those entries don't survive the merge as
 * "unknown" duplicates of the hook's new, renamed form. Groups left with no
 * hooks are dropped entirely rather than kept as an empty shell.
 */
function stripObsoleteHookCommands(
  hooks: Record<string, HookGroup[]> | undefined,
): Record<string, HookGroup[]> | undefined {
  if (!hooks) return hooks;
  const result: Record<string, HookGroup[]> = {};
  for (const [eventType, groups] of Object.entries(hooks)) {
    const cleaned = groups
      .map((group) => ({
        ...group,
        hooks: (group.hooks ?? []).filter(
          (h) => !OBSOLETE_HELPER_NAMES.some((name) => commandOf(h)?.includes(name)),
        ),
      }))
      .filter((group) => (group.hooks?.length ?? 0) > 0);
    if (cleaned.length > 0) result[eventType] = cleaned;
  }
  return result;
}

/**
 * #655: drop an existing hook whose helper and argument a generated hook
 * already runs under a different command form (an older wrapper), so --force
 * replaces it instead of running both. A hook only matches within its own
 * event and matcher; user hooks that run something else are untouched.
 */
function stripSupersededHookCommands(
  hooks: Record<string, HookGroup[]> | undefined,
  generated: Record<string, HookGroup[]>,
): Record<string, HookGroup[]> | undefined {
  if (!hooks) return hooks;
  const current = new Map<string, Set<string>>();
  for (const [event, groups] of Object.entries(generated))
    for (const g of groups)
      for (const h of g.hooks ?? []) {
        const command = commandOf(h);
        if (command === undefined) continue;
        const k = hookKey(event, g.matcher, command);
        (current.get(k) ?? current.set(k, new Set()).get(k)!).add(command);
      }
  const result: Record<string, HookGroup[]> = {};
  for (const [event, groups] of Object.entries(hooks)) {
    const cleaned = groups
      .map((g) => ({
        ...g,
        hooks: (g.hooks ?? []).filter((h) => {
          const command = commandOf(h);
          if (command === undefined) return true;
          const same = current.get(hookKey(event, g.matcher, command));
          return !same || same.has(command);
        }),
      }))
      .filter((g) => (g.hooks?.length ?? 0) > 0);
    if (cleaned.length > 0) result[event] = cleaned;
  }
  return result;
}

/**
 * Merge freshly generated hooks into an existing hooks object without losing
 * hook registrations the generator doesn't itself produce, and without
 * reshuffling hook blocks the existing file already had.
 *
 * For each event type present on either side: a type absent from one side is
 * taken verbatim from the other. When both sides define the type, block
 * ("hook group") order is resolved per mergeEventGroupsPreservingOrder.
 *
 * Two tradeoffs of this approach, by design:
 * - Order is preserved at the group ("block") level, not for individual
 *   hook entries inside a block the generator owns: a block that still has
 *   a template counterpart always gets that counterpart's content verbatim
 *   (needed so e.g. a stale timeout gets refreshed to the current default),
 *   which may reorder entries *within* that one block relative to before.
 * - Matching is by exact command string, same as before this function
 *   existed. If a future change to the generator's command template changes
 *   what it emits for an existing hook, the old emitted form will look
 *   "unknown" and be preserved alongside the new one (duplicate execution)
 *   rather than replaced. That's the safer failure mode for the original
 *   data-loss bug (#1484) this function was written to fix — visible
 *   duplication beats silent loss — but worth knowing about.
 */
function mergeHooksPreservingUnknown(
  existingHooks: Record<string, HookGroup[]> | undefined,
  generatedHooks: Record<string, HookGroup[]>,
): Record<string, HookGroup[]> {
  const existing = existingHooks || {};
  const merged: Record<string, HookGroup[]> = {};

  for (const eventType of new Set([...Object.keys(existing), ...Object.keys(generatedHooks)])) {
    const generatedGroups = generatedHooks[eventType];
    const existingGroups = existing[eventType];

    if (!existingGroups) {
      merged[eventType] = generatedGroups;
      continue;
    }
    if (!generatedGroups) {
      merged[eventType] = existingGroups;
      continue;
    }

    merged[eventType] = mergeEventGroupsPreservingOrder(existingGroups, generatedGroups);
  }

  return merged;
}

/**
 * Merge one event type's existing and generated hook-group arrays.
 *
 * Groups are matched to a same-event counterpart by matcher, bucketing an
 * absent `matcher` together with an explicit `"matcher": ""` — the same
 * convention this function used before this change existed. (Claude Code's
 * hooks reference documents matcher *support*, and what it matches against,
 * per event type — e.g. SessionStart's matcher is the session-start reason,
 * not a tool name — but only UserPromptSubmit and Stop are documented as
 * having no matcher support at all; whether an empty-string matcher and an
 * absent one behave identically at runtime on the events that *do* support
 * one isn't itself documented, just inferred from ordinary regex semantics.
 * It doesn't matter for correctness here either way: this bucketing is only
 * this function's own notion of "which block is this", never applied to
 * change what's written — each emitted group's `matcher` field is always
 * copied verbatim from whichever side, generated or preserved-existing, it
 * came from.) Walking the *existing* array in its original order:
 *   - An existing group whose matcher still has an unclaimed generated
 *     counterpart is replaced in place, at its original position, with that
 *     generated group's content (refreshing command/timeout to current
 *     defaults — matches this function's behavior before this change).
 *   - Any of that existing group's hooks whose command isn't produced by
 *     *any* generated group in this event type (e.g. a hand-added extra
 *     hook sharing a matcher with a generator-owned block) would otherwise
 *     be silently dropped by the replacement above — those are preserved as
 *     an additional group immediately after it.
 *   - An existing group whose matcher has no generated counterpart at all
 *     (removed by the template, or always custom) is kept at its original
 *     position, minus any hooks that a generated group *does* produce under
 *     a different matcher (already represented there; keeping them here too
 *     would duplicate them).
 * Generated groups whose matcher never appears in the existing array at all
 * are genuinely new template blocks — those are appended at the end, in the
 * template's own order.
 */
function mergeEventGroupsPreservingOrder(
  existingGroups: HookGroup[],
  generatedGroups: HookGroup[],
): HookGroup[] {
  const matcherKey = (group: HookGroup): string => group.matcher ?? '';

  const knownCommands = new Set(
    generatedGroups.flatMap((group) => (group.hooks ?? []).map(commandOf)),
  );

  const generatedByMatcher = new Map<string, HookGroup[]>();
  for (const group of generatedGroups) {
    const key = matcherKey(group);
    const bucket = generatedByMatcher.get(key);
    if (bucket) bucket.push(group);
    else generatedByMatcher.set(key, [group]);
  }

  const used = new Set<HookGroup>();
  const result: HookGroup[] = [];

  for (const existingGroup of existingGroups) {
    const key = matcherKey(existingGroup);
    const candidate = (generatedByMatcher.get(key) ?? []).find((group) => !used.has(group));
    const unknownHooks = (existingGroup.hooks ?? []).filter(
      (h) => commandOf(h) === undefined || !knownCommands.has(commandOf(h)),
    );

    if (candidate) {
      used.add(candidate);
      result.push(candidate);
      if (unknownHooks.length > 0) {
        result.push(key ? { matcher: key, hooks: unknownHooks } : { hooks: unknownHooks });
      }
    } else if (unknownHooks.length > 0) {
      result.push(key ? { matcher: key, hooks: unknownHooks } : { hooks: unknownHooks });
    }
    // else: every hook in this existing group is produced by a generated
    // group under a different matcher — already placed there (or will be
    // appended below); nothing to place at this position.
  }

  for (const group of generatedGroups) {
    if (!used.has(group)) result.push(group);
  }

  return result;
}
