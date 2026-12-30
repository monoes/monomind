/**
 * `init upgrade`: move an existing project's hook commands to the ones that
 * find node outside PATH (node-resolve.ts). Only a command an earlier init
 * generated is replaced; one the user changed is left as it is and reported.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { backup } from '../platform-adapters/mutation.js';
import { CODEX_GATE_MATCHER, codexHookCommand } from './codex-generator.js';
import type { FileGuard } from './file-guard.js';
import { atomicWriteFile } from './fs-helpers.js';
import {
  generateHooksConfig,
  generateStatusLineConfig,
  hookCmd,
  hookHandlerCmd,
  KG_DISTILL_GUARD,
  RESOLVE_PROJECT_DIR_ASSIGN,
} from './settings-generator-hooks.js';
import { MAX_EXEC_FILE_BYTES } from './shared.js';
import { DEFAULT_INIT_OPTIONS } from './types.js';
import type { UpgradeResult } from './upgrade-steps.js';

const escaped = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const SCRIPT = String.raw`\.claude/helpers/[\w./-]+\.(?:cjs|mjs|js)`;
const SUB = '(?: [a-z][a-z0-9-]*)?';
const NODE = String.raw`(?:node|"[^"']*node(?:\.exe)?")`;
const ENV_DIR = String.raw`(?:\$\{CLAUDE_PROJECT_DIR:-\.\}|%CLAUDE_PROJECT_DIR%|\$CLAUDE_PROJECT_DIR)`;
const SEARCH = escaped(RESOLVE_PROJECT_DIR_ASSIGN);
/** The Stop guard of earlier releases, which only ran the hook when asked. */
const OPT_IN = String.raw`\[ "\$MONOMIND_[A-Z_]+" = true \] \|\| exit 0;`;
/** The Stop guard as releases wrote it, whatever KG_DISTILL_GUARD says now. */
const RELEASED_GUARD =
  'case "$MONOMIND_KG_NUDGE" in 0|false|off|no) exit 0;; esac; ' +
  '[ -z "$MONOMIND_ORG_ROLE$MONOMIND_ORG_NAME$MONOMIND_SDK_AGENT$MONOMIND_AGENT_EXEC" ] || exit 0;';
const GUARD = `(?:(?:${escaped(KG_DISTILL_GUARD)}|${escaped(RELEASED_GUARD)}|${OPT_IN}) )?`;
/** The status line `init upgrade --settings` once filled in. */
const NODE_E_STATUSLINE = `node -e "var c=require('child_process'),p=require('path'),r;try{r=c.execSync('git rev-parse --show-toplevel',{encoding:'utf8'}).trim()}catch(e){r=process.cwd()}var s=p.join(r,'.claude/helpers/statusline.cjs');process.argv.splice(1,0,s);require(s)"`;

/** The gate command of releases that found node already but did not name the host. */
const PRE_BASH_WITHOUT_HOST = hookHandlerCmd('pre-bash').replace('MONOMIND_HOOK_HOST=claude ', '');

/** Every command form an earlier init (or `guidance setup`) wrote. */
const GENERATED = [
  escaped(PRE_BASH_WITHOUT_HOST),
  String.raw`sh -c '${GUARD}${SEARCH} exec node "\$p/${SCRIPT}"${SUB}'`,
  String.raw`node "\$\(${SEARCH} echo "\$p"\)/${SCRIPT}"${SUB}`,
  `sh -c 'exec ${NODE} "${ENV_DIR}/${SCRIPT}"${SUB}'`,
  `(?:cmd /c )?${NODE} "?(?:${ENV_DIR}/)?${SCRIPT}"?${SUB}`,
  escaped(NODE_E_STATUSLINE),
].map((form) => new RegExp(`^${form}$`));

const CALL = /\.claude\/helpers\/([\w./-]+\.(?:cjs|mjs|js))["')]*(?:[ \t]+([a-z][a-z0-9-]*))?/g;

/** `<script> <subcommand>` of the helper a command runs, or undefined. */
function callOf(command: string): string | undefined {
  const m = [...command.matchAll(CALL)].pop();
  return m && `${m[1]} ${m[2] ?? ''}`.trim();
}

/** A hook of an earlier release with no current command: the same, made quiet. */
function retired(command: string): string | undefined {
  if (!GENERATED.some((form) => form.test(command))) return undefined;
  const [, script, sub] = [...command.matchAll(CALL)].pop() ?? [];
  if (!/^(?:hook-handler\.cjs|auto-memory-hook\.mjs|graphify-freshen\.cjs)$/.test(script ?? ''))
    return undefined;
  return hookCmd(`.claude/helpers/${script}`, sub);
}

interface Entry {
  command?: unknown;
}

/** Replace the generated commands in parsed settings.json, in place. */
function moveSettingsCommands(settings: Record<string, any>): {
  moved: number;
  gate: boolean;
  kept: string[];
} {
  const hooks = generateHooksConfig({ ...DEFAULT_INIT_OPTIONS.hooks, stop: true });
  const reference = [
    ...Object.values(hooks as Record<string, { hooks: { command: string }[] }[]>).flatMap(
      (groups) => groups.flatMap((g) => g.hooks),
    ),
    generateStatusLineConfig(DEFAULT_INIT_OPTIONS) as { command: string },
  ];
  const current = new Map(reference.map((h) => [callOf(h.command), h.command]));

  let moved = 0;
  let gate = false;
  const kept: string[] = [];
  const move = (entry: Entry | undefined, label: string) => {
    const command = entry?.command;
    if (typeof command !== 'string') return;
    const id = callOf(command);
    let next = id === undefined ? undefined : (current.get(id) ?? retired(command));
    if (!entry || !next || command === next) return;
    if (!GENERATED.some((form) => form.test(command))) {
      if (!command.includes('.monomind/node-path')) kept.push(`${label}: ${id}`);
      return;
    }
    const optIn = new RegExp(OPT_IN).exec(command)?.[0];
    // Session notes are opt-in now: the current guard replaces the old one.
    if (optIn && !next.includes(KG_DISTILL_GUARD))
      next = next.replace("sh -c '", () => `sh -c '${optIn} `);
    entry.command = next;
    if (command === PRE_BASH_WITHOUT_HOST) gate = true;
    else moved++;
  };

  for (const [event, groups] of Object.entries(settings.hooks ?? {})) {
    if (!Array.isArray(groups)) continue;
    for (const group of groups)
      if (Array.isArray(group?.hooks)) for (const entry of group.hooks) move(entry, event);
  }
  move(settings.statusLine, 'statusLine');
  return { moved, gate, kept };
}

const OLD_CODEX = JSON.stringify('node .codex/hooks/monomind-hook.cjs');

/** The same for the hooks in `.codex/config.toml`. */
function moveCodexCommands(toml: string): { content: string; kept: string[] } {
  const kept: string[] = [];
  const tables = toml.split(/^(?=\[\[hooks\.\w+\]\])/m).map((table) => {
    const event = /^\[\[hooks\.(\w+)\]\]/.exec(table)?.[1];
    if (!event) return table;
    const gate = event === 'PreToolUse';
    let moved = false;
    const next = table.replace(/^command\s*=\s*(.*?)(?=\r?$)/gm, (line, value: string) => {
      if (value === OLD_CODEX) {
        moved = true;
        return `command = ${JSON.stringify(codexHookCommand(gate))}`;
      }
      if (value.includes('monomind-hook.cjs') && !value.includes('.monomind/node-path'))
        kept.push(`${event}: monomind-hook.cjs`);
      return line;
    });
    // The new gate blocks without node, so it must not run for reading tools.
    return moved && gate
      ? next.replace(
          /^matcher = "\.\*"(?=\r?$)/m,
          () => `matcher = ${JSON.stringify(CODEX_GATE_MATCHER)}`,
        )
      : next;
  });
  return { content: tables.join(''), kept };
}

const keptWarning = (file: string, kept: string[]) =>
  `${file}: left your customised hook(s) as they are: ${kept.join(', ')}. They only find node on ` +
  'PATH, so without it they do not run, and a safety check does not block. To move one, delete ' +
  'its command and run `monomind init upgrade --settings`, or compare with a fresh `monomind init`.';

function readSmall(file: string): string | undefined {
  if (!fs.existsSync(file) || fs.statSync(file).size > MAX_EXEC_FILE_BYTES) return undefined;
  return fs.readFileSync(file, 'utf-8');
}

/** The `init upgrade` step: both files, backed up before a change. */
export function moveHookCommands(targetDir: string, result: UpgradeResult, guard: FileGuard): void {
  const write = (file: string, content: string) => {
    backup(file, targetDir, false, guard.backupDir);
    atomicWriteFile(file, content);
    const name = path.relative(targetDir, file).split(path.sep).join('/');
    if (!result.updated.includes(name)) result.updated.push(name);
  };

  const settingsPath = path.join(targetDir, '.claude', 'settings.json');
  let settings: unknown;
  try {
    settings = JSON.parse(readSmall(settingsPath) ?? 'null');
  } catch {
    // not JSON: the permission step reports it
  }
  if (settings && typeof settings === 'object' && !Array.isArray(settings)) {
    const { moved, gate, kept } = moveSettingsCommands(settings as Record<string, any>);
    if (moved > 0 || gate) {
      write(settingsPath, JSON.stringify(settings, null, 2));
      result.settingsUpdated = [
        ...(result.settingsUpdated ?? []),
        ...(moved > 0 ? [`hooks: ${moved} command(s) now find node when PATH has none`] : []),
        ...(gate ? ['hooks: the command gate can ask before a recoverable command'] : []),
      ];
    }
    if (kept.length > 0) guard.warnings.push(keptWarning('.claude/settings.json', kept));
  }

  const codexPath = path.join(targetDir, '.codex', 'config.toml');
  const toml = readSmall(codexPath);
  if (toml === undefined) return;
  const { content, kept } = moveCodexCommands(toml);
  if (content !== toml) {
    write(codexPath, content);
    result.codexHooksChanged = true;
  }
  if (kept.length > 0) guard.warnings.push(keptWarning('.codex/config.toml', kept));
}
