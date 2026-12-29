/**
 * Monomind-owned hooks in .claude/settings.json: find them, add the ones an
 * older install is missing, and fix timeouts written in milliseconds.
 *
 * A hook is monomind-owned when its command runs a script under
 * `.claude/helpers/` (hook-handler.cjs, handlers/capture-handler.cjs,
 * auto-memory-hook.mjs, standalone helpers). Every other hook is the user's
 * and is never touched.
 *
 * Claude Code reads a hook `timeout` in SECONDS. Installs before 2.17 wrote
 * milliseconds (4000, 10000, ...), which Claude Code reads as hours. No real
 * hook timeout is over 600 s, so a monomind-owned timeout above 600 is a
 * millisecond value.
 */

import * as fs from 'node:fs';
import { NO_NODE_BLOCKS, NO_NODE_QUIET, RESOLVE_NODE_ASSIGN } from './node-lookup.js';
import { KG_DISTILL_GUARD, RESOLVE_PROJECT_DIR_ASSIGN } from './settings-generator-hooks.js';
import { MAX_EXEC_FILE_BYTES } from './shared.js';

/** A single hook command entry inside a hook group's `hooks` array. */
export interface HookEntry {
  type?: string;
  command?: string;
  timeout?: number;
  async?: boolean;
  [key: string]: unknown;
}

/** A hook group as it appears in settings.json's `hooks.<Event>` arrays. */
export interface HookGroup {
  matcher?: string;
  hooks?: HookEntry[];
  [key: string]: unknown;
}

export type HooksByEvent = Record<string, HookGroup[]>;

/** Largest timeout (seconds) treated as already in seconds. */
export const MAX_SECONDS_TIMEOUT = 600;

const HELPER_SCRIPT = /\.claude\/helpers\/(?:[\w.-]+\/)*[\w.-]+\.(?:cjs|mjs|js)/;
const escaped = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Standalone helper scripts monomind itself registers in settings.json (no subcommand). */
const MONOMIND_STANDALONE_HOOK_SCRIPTS: ReadonlySet<string> = new Set([
  'control-start.cjs',
  'graphify-freshen.cjs',
  'mesh-inbox.cjs',
  'mesh-title.cjs',
  'monograph-freshen.cjs',
  'monolean-activate.cjs',
  'monolean-propagate.cjs',
  'monolean-tracker.cjs',
  'statusline.cjs',
]);

/** Helper scripts monomind registers with an explicit subcommand argument. */
const MONOMIND_SUBCOMMAND_HOOK_SCRIPTS: Readonly<Record<string, ReadonlySet<string>>> = {
  'auto-memory-hook.mjs': new Set(['import', 'sync']),
  'handlers/capture-handler.cjs': new Set([
    'subagent-start',
    'subagent-stop',
    'pretool',
    'posttool',
  ]),
  'hook-handler.cjs': new Set([
    'adr-draft',
    'budget-status',
    'compact-auto',
    'compact-manual',
    'graph-status',
    'kg-distill',
    'knowledge-block',
    'knowledge-gate',
    'knowledge-reindex',
    'loops-status',
    'model-guard',
    'notify',
    'post-bash',
    'post-edit',
    'post-graph-tool',
    'post-task',
    'pre-agent',
    'pre-bash',
    'pre-edit',
    'pre-search',
    'pre-task',
    'pre-write',
    'route',
    'session-end',
    'session-restore',
    'status',
    'task-completed',
    'teammate-idle',
  ]),
};

const NODE_BIN = String.raw`(?:node|"[^"']*node(?:\.exe)?")`;
const ENV_DIR = String.raw`(?:\$\{CLAUDE_PROJECT_DIR:-\.\}|%CLAUDE_PROJECT_DIR%|\$CLAUDE_PROJECT_DIR)`;
const SEARCH = escaped(RESOLVE_PROJECT_DIR_ASSIGN);
const SHORT_PROJECT_DIR = escaped('p="$CLAUDE_PROJECT_DIR";');
const NODE_RESOLVE = `${escaped(RESOLVE_NODE_ASSIGN)} (?:${escaped(NO_NODE_BLOCKS)}|${escaped(NO_NODE_QUIET)})`;
const OPT_IN_GUARD = String.raw`\[ "\$MONOMIND_[A-Z_]+" = true \] \|\| exit 0;`;
const RELEASED_KG_GUARD = escaped(
  'case "$MONOMIND_KG_NUDGE" in 0|false|off|no) exit 0;; esac; ' +
    '[ -z "$MONOMIND_ORG_ROLE$MONOMIND_ORG_NAME$MONOMIND_SDK_AGENT$MONOMIND_AGENT_EXEC" ] || exit 0;',
);
const SHORT_RELEASED_KG_GUARD = escaped(
  'case "$MONOMIND_KG_NUDGE" in 0|false|off|no) exit 0;; esac;',
);
const STOP_GUARD = `(?:(?:${escaped(KG_DISTILL_GUARD)}|${RELEASED_KG_GUARD}|${SHORT_RELEASED_KG_GUARD}|${OPT_IN_GUARD}) )?`;
const SCRIPT_PATH = String.raw`((?:[\w.-]+\/)*[\w.-]+\.(?:cjs|mjs|js))`;
const SCRIPT_PATH_WIN = String.raw`((?:[\w.-]+[\/\\])*[\w.-]+\.(?:cjs|mjs|js))`;
const SUB_ARG = '(?: ([a-z][a-z0-9-]*))?';
const GIT_ROOT_RESOLVER = escaped(
  "var c=require('child_process'),p=require('path'),u=require('url'),r;" +
    "try{r=c.execSync('git rev-parse --show-toplevel',{encoding:'utf8'}).trim()}" +
    'catch(e){r=process.cwd()}',
);
const NODE_E_STATUSLINE =
  `node -e "var c=require('child_process'),p=require('path'),r;` +
  `try{r=c.execSync('git rev-parse --show-toplevel',{encoding:'utf8'}).trim()}` +
  `catch(e){r=process.cwd()}var s=p.join(r,'.claude/helpers/statusline.cjs');` +
  `process.argv.splice(1,0,s);require(s)"`;

const HOST_ENV = '(?:MONOMIND_HOOK_HOST=claude )?';
/** Exact whole-command forms monomind has generated across releases. */
const GENERATED_HOOK_FORMS: readonly RegExp[] = [
  new RegExp(
    String.raw`^sh -c '${STOP_GUARD}${SEARCH} ${NODE_RESOLVE} ${HOST_ENV}exec "\$n" "\$p\/\.claude\/helpers\/${SCRIPT_PATH}"${SUB_ARG}'$`,
  ),
  new RegExp(
    String.raw`^sh -c '${STOP_GUARD}(?:(?:${SEARCH}|${SHORT_PROJECT_DIR}) )?exec ${NODE_BIN} "(?:\$p|${ENV_DIR})\/\.claude\/helpers\/${SCRIPT_PATH}"${SUB_ARG}'$`,
  ),
  new RegExp(
    String.raw`^node "\$\((?:${SEARCH} )?echo "\$p"\)\/\.claude\/helpers\/${SCRIPT_PATH}"${SUB_ARG}$`,
  ),
  new RegExp(
    String.raw`^(?:cmd \/c )?${NODE_BIN} "?(?:(?:\.|${ENV_DIR})[\/\\])?\.claude[\/\\]helpers[\/\\]${SCRIPT_PATH_WIN}"?${SUB_ARG}(?: 2>\/dev\/null(?: \|\| true)?)?$`,
  ),
  new RegExp(
    `^node -e "(?:${GIT_ROOT_RESOLVER})?var f=p\\.join\\(r,'\\.claude\\/helpers\\/(auto-memory-hook\\.mjs)'\\);import\\(u\\.pathToFileURL\\(f\\)\\.href\\)" (import|sync)$`,
  ),
];

function validatedHookId(rawScript: string, sub: string | undefined): string | undefined {
  const script = rawScript.replace(/\\/g, '/');
  if (MONOMIND_STANDALONE_HOOK_SCRIPTS.has(script)) {
    return sub === undefined ? script : undefined;
  }
  const subs = Object.hasOwn(MONOMIND_SUBCOMMAND_HOOK_SCRIPTS, script)
    ? MONOMIND_SUBCOMMAND_HOOK_SCRIPTS[script]
    : undefined;
  if (subs && sub !== undefined && subs.has(sub)) {
    return `${script} ${sub}`;
  }
  return undefined;
}

/**
 * `<script> <subcommand>` for an exact monomind-generated hook command
 * (current or older release forms), or undefined for any user hook — including
 * a user file placed in `.claude/helpers/`, a `$HOME/.claude/helpers/...`
 * invocation, or a chained command (`echo a && ...`), which is kept whole.
 */
export function monomindHookId(command: unknown): string | undefined {
  if (typeof command !== 'string') return undefined;
  const trimmed = command.trim();
  if (trimmed === NODE_E_STATUSLINE) return 'statusline.cjs';
  for (const form of GENERATED_HOOK_FORMS) {
    const match = form.exec(trimmed);
    if (match) return validatedHookId(match[1], match[2]);
  }
  return undefined;
}

/** A hook's id may also be satisfied under another event (older layouts). */
const EQUIVALENT_EVENTS: Record<string, string[]> = {};

function idsIn(hooks: HooksByEvent, event: string): Set<string> {
  const ids = new Set<string>();
  for (const group of hooks[event] ?? []) {
    for (const entry of group?.hooks ?? []) {
      const id = monomindHookId(entry?.command);
      if (id) ids.add(id);
    }
  }
  return ids;
}

function present(hooks: HooksByEvent, event: string, id: string): boolean {
  return (EQUIVALENT_EVENTS[id] ?? [event]).some((e) => idsIn(hooks, e).has(id));
}

/** Monomind hooks in `reference` that `existing` lacks, as `Event: id`. */
export function missingMonomindHooks(existing: HooksByEvent, reference: HooksByEvent): string[] {
  const missing: string[] = [];
  for (const [event, groups] of Object.entries(reference)) {
    for (const group of groups) {
      for (const entry of group.hooks ?? []) {
        const id = monomindHookId(entry.command);
        if (id && !present(existing, event, id)) missing.push(`${event}: ${id}`);
      }
    }
  }
  return missing;
}

/** Monomind-owned hook entries whose timeout is in milliseconds. */
export function msTimeoutHooks(existing: HooksByEvent): string[] {
  const out: string[] = [];
  for (const [event, groups] of Object.entries(existing)) {
    if (!Array.isArray(groups)) continue;
    for (const group of groups) {
      for (const entry of group?.hooks ?? []) {
        const id = monomindHookId(entry?.command);
        if (id && typeof entry.timeout === 'number' && entry.timeout > MAX_SECONDS_TIMEOUT)
          out.push(`${event}: ${id} (${entry.timeout})`);
      }
    }
  }
  return out;
}

export interface HookMergeResult {
  hooks: HooksByEvent;
  /** `Event: id` of every hook added. */
  added: string[];
  /** How many monomind-owned timeouts were converted from ms to seconds. */
  timeoutsFixed: number;
  /** `Event: id` of every command replaced by the reference's (see LEGACY_GUARDS). */
  refreshed: string[];
  /** `Event: id` of every existing monomind-owned side-effect hook marked `async: true`. */
  asyncUpdated: string[];
}

/**
 * Commands written with a shell guard that a later version changed. The guard
 * decides whether `node` starts at all, so an install that keeps an old one
 * keeps the old behaviour. Refresh both the oldest `= true`-only guard and the
 * default-on `0|false|off|no` guard to the current opt-in guard (#903).
 */
const LEGACY_GUARDS: Record<string, readonly string[]> = {
  'hook-handler.cjs kg-distill': [
    'case "$MONOMIND_KG_NUDGE" in 0|false|off|no) exit 0;; esac;',
    '[ "$MONOMIND_KG_NUDGE" = true ] || exit 0;',
  ],
};

function hasLegacyGuard(id: string, command: unknown): boolean {
  const patterns = LEGACY_GUARDS[id];
  if (!patterns) return false;
  const text = String(command ?? '');
  return patterns.some((pattern) => text.includes(pattern));
}

/**
 * Replace only monomind hook commands that still carry a retired shell guard
 * (LEGACY_GUARDS), without adding, removing or modifying any other hook.
 */
export function refreshLegacyMonomindGuards(
  existing: HooksByEvent,
  reference: HooksByEvent,
): { hooks: HooksByEvent; refreshed: string[] } {
  const hooks: HooksByEvent = JSON.parse(JSON.stringify(existing ?? {}));
  const refreshed: string[] = [];
  for (const [event, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) continue;
    for (const entry of groups.flatMap((g) => g?.hooks ?? [])) {
      const id = monomindHookId(entry?.command);
      if (!id || !hasLegacyGuard(id, entry.command)) continue;
      const current = (reference[event] ?? [])
        .flatMap((g) => g.hooks ?? [])
        .find((e) => monomindHookId(e.command) === id);
      if (!current?.command) continue;
      entry.command = current.command;
      refreshed.push(`${event}: ${id}`);
    }
  }
  return { hooks: refreshed.length > 0 ? hooks : existing, refreshed };
}

/**
 * Add every monomind hook in `reference` that `existing` lacks, convert
 * monomind-owned millisecond timeouts to seconds, and mark existing
 * monomind-owned side-effect hooks `async: true` when `reference` sets it
 * for that event. A missing hook joins the existing group with the same
 * matcher, else a new group is appended. User hooks are left as they are;
 * nothing is removed; running it twice changes nothing the second time.
 */
export function mergeMonomindHooks(
  existing: HooksByEvent,
  reference: HooksByEvent,
): HookMergeResult {
  const hooks: HooksByEvent = JSON.parse(JSON.stringify(existing ?? {}));
  let timeoutsFixed = 0;
  const refreshed: string[] = [];
  const asyncUpdated: string[] = [];
  for (const groups of Object.values(hooks)) {
    if (!Array.isArray(groups)) continue;
    for (const group of groups) {
      for (const entry of group?.hooks ?? []) {
        if (
          monomindHookId(entry?.command) &&
          typeof entry.timeout === 'number' &&
          entry.timeout > MAX_SECONDS_TIMEOUT
        ) {
          entry.timeout = Math.ceil(entry.timeout / 1000);
          timeoutsFixed++;
        }
      }
    }
  }

  for (const [event, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) continue;
    const asyncIds = new Set<string>();
    for (const refGroup of reference[event] ?? []) {
      for (const refEntry of refGroup.hooks ?? []) {
        if (refEntry.async === true) {
          const refId = monomindHookId(refEntry.command);
          if (refId) asyncIds.add(refId);
        }
      }
    }
    for (const entry of groups.flatMap((g) => g?.hooks ?? [])) {
      const id = monomindHookId(entry?.command);
      if (!id) continue;
      if (asyncIds.has(id) && entry.async === undefined) {
        entry.async = true;
        asyncUpdated.push(`${event}: ${id}`);
      }
      if (!hasLegacyGuard(id, entry.command)) continue;
      const current = (reference[event] ?? [])
        .flatMap((g) => g.hooks ?? [])
        .find((e) => monomindHookId(e.command) === id);
      if (!current?.command) continue;
      entry.command = current.command;
      refreshed.push(`${event}: ${id}`);
    }
  }

  const added: string[] = [];
  for (const [event, refGroups] of Object.entries(reference)) {
    for (const refGroup of refGroups) {
      const missing = (refGroup.hooks ?? []).filter((entry) => {
        const id = monomindHookId(entry.command);
        return id !== undefined && !present(hooks, event, id);
      });
      if (missing.length === 0) continue;
      if (!Array.isArray(hooks[event])) hooks[event] = [];
      const target = hooks[event].find((g) => (g?.matcher ?? '') === (refGroup.matcher ?? ''));
      const copies = missing.map((e) => ({ ...e }));
      if (target) target.hooks = [...(target.hooks ?? []), ...copies];
      else
        hooks[event].push(
          refGroup.matcher !== undefined
            ? { matcher: refGroup.matcher, hooks: copies }
            : { hooks: copies },
        );
      for (const e of missing) added.push(`${event}: ${monomindHookId(e.command)}`);
    }
  }
  return { hooks, added, timeoutsFixed, refreshed, asyncUpdated };
}

/**
 * hook-handler.cjs subcommands an older init registered that no longer have a
 * handler: an entry for one only spawns a node process on every matching event.
 */
export const RETIRED_HOOK_HANDLERS: readonly string[] = ['post-bash'];

const RETIRED_IDS = new Set(RETIRED_HOOK_HANDLERS.map((name) => `hook-handler.cjs ${name}`));

/**
 * Remove monomind-owned hook entries that run a retired hook-handler.cjs
 * subcommand, dropping a group (and an event) they leave empty. User hooks are
 * kept. Returns the hooks and `Event: id` of every entry removed.
 */
export function removeRetiredMonomindHooks(existing: HooksByEvent): {
  hooks: HooksByEvent;
  removed: string[];
} {
  const removed: string[] = [];
  const hooks: HooksByEvent = {};
  for (const [event, groups] of Object.entries(existing ?? {})) {
    if (!Array.isArray(groups)) {
      hooks[event] = groups;
      continue;
    }
    const kept: HookGroup[] = [];
    for (const group of groups) {
      if (!Array.isArray(group?.hooks)) {
        kept.push(group);
        continue;
      }
      const entries = group.hooks.filter((entry) => {
        const id = monomindHookId(entry?.command);
        if (!id || !RETIRED_IDS.has(id)) return true;
        removed.push(`${event}: ${id}`);
        return false;
      });
      if (entries.length === group.hooks.length) kept.push(group);
      else if (entries.length > 0) kept.push({ ...group, hooks: entries });
    }
    if (kept.length > 0 || groups.length === 0) hooks[event] = kept;
  }
  return { hooks: removed.length > 0 ? hooks : existing, removed };
}

/**
 * Remove monomind-owned hook entries under `events`, dropping any group (and
 * event) left empty by the removal. User hooks and already-empty events stay
 * untouched. Returns the hooks and `Event: id` of every entry removed.
 */
export function removeMonomindHooksForEvents(
  existing: HooksByEvent,
  events: readonly string[],
): {
  hooks: HooksByEvent;
  removed: string[];
} {
  const target = new Set(events);
  const removed: string[] = [];
  const hooks: HooksByEvent = {};
  for (const [event, groups] of Object.entries(existing ?? {})) {
    if (!target.has(event) || !Array.isArray(groups)) {
      hooks[event] = groups;
      continue;
    }
    const kept: HookGroup[] = [];
    for (const group of groups) {
      if (!Array.isArray(group?.hooks)) {
        kept.push(group);
        continue;
      }
      const entries = group.hooks.filter((entry) => {
        const id = monomindHookId(entry?.command);
        if (!id) return true;
        removed.push(`${event}: ${id}`);
        return false;
      });
      if (entries.length === group.hooks.length) kept.push(group);
      else if (entries.length > 0) kept.push({ ...group, hooks: entries });
    }
    if (kept.length > 0 || groups.length === 0) hooks[event] = kept;
  }
  return { hooks: removed.length > 0 ? hooks : existing, removed };
}

/**
 * True when a hook command references `.claude/helpers/<script>.(cjs|mjs|js)`
 * or matches a generated monomind hook form (used for install detection).
 */
export function hasMonomindHookCommand(command: unknown): boolean {
  return (
    typeof command === 'string' &&
    (HELPER_SCRIPT.test(command) || monomindHookId(command) !== undefined)
  );
}

/**
 * True when settings.json holds monomind content: a monomind-owned hook or a
 * `monomind` key. Plain Claude Code settings are merged into, not a prior init.
 * A file too large to read is counted as initialized; an unparseable one is not
 * (init leaves it untouched and says so).
 */
export function hasMonomindSettings(settingsPath: string): boolean {
  if (!fs.existsSync(settingsPath)) return false;
  if (fs.statSync(settingsPath).size > MAX_EXEC_FILE_BYTES) return true;
  let settings: { monomind?: unknown; hooks?: unknown };
  try {
    settings = JSON.parse(fs.readFileSync(settingsPath, 'utf-8'));
  } catch {
    return false;
  }
  if (!settings || typeof settings !== 'object') return false;
  if (settings.monomind !== undefined) return true;
  const hooks = settings.hooks;
  if (!hooks || typeof hooks !== 'object') return false;
  return Object.values(hooks as HooksByEvent).some(
    (groups) =>
      Array.isArray(groups) &&
      groups.some(
        (group) =>
          Array.isArray(group?.hooks) &&
          group.hooks.some((entry) => hasMonomindHookCommand(entry?.command)),
      ),
  );
}
