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
import { NO_NODE_QUIET, RESOLVE_NODE_ASSIGN } from './node-resolve.js';
import {
  generateHooksConfig,
  generateStatusLineConfig,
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
const GUARD = `(?:(?:${escaped(KG_DISTILL_GUARD)}|${OPT_IN}) )?`;

/** Every command form an earlier init (or `guidance setup`) wrote. */
const GENERATED = [
  String.raw`sh -c '${GUARD}${SEARCH} exec node "\$p/${SCRIPT}"${SUB}'`,
  String.raw`node "\$\(${SEARCH} echo "\$p"\)/${SCRIPT}"${SUB}`,
  `sh -c 'exec ${NODE} "${ENV_DIR}/${SCRIPT}"${SUB}'`,
  `(?:cmd /c )?${NODE} "?(?:${ENV_DIR}/)?${SCRIPT}"?${SUB}`,
].map((form) => new RegExp(`^${form}$`));

const CALL = /\.claude\/helpers\/([\w./-]+\.(?:cjs|mjs|js))["')]*(?:[ \t]+([a-z][a-z0-9-]*))?/g;

/** `<script> <subcommand>` of the helper a command runs, or undefined. */
function callOf(command: string): string | undefined {
  const m = [...command.matchAll(CALL)].pop();
  return m && `${m[1]} ${m[2] ?? ''}`.trim();
}

/** A hook of an earlier release with no current command: the same, made quiet. */
function retired(command: string): string | undefined {
  if (!/\/(?:hook-handler\.cjs|auto-memory-hook\.mjs)"/.test(command)) return undefined;
  if (!GENERATED.some((form) => form.test(command))) return undefined;
  const next = command.replace(
    ' exec node "$p/',
    () => ` ${RESOLVE_NODE_ASSIGN} ${NO_NODE_QUIET} exec "$n" "$p/`,
  );
  return next === command ? undefined : next;
}

interface Entry {
  command?: unknown;
}

/** Replace the generated commands in parsed settings.json, in place. */
function moveSettingsCommands(settings: Record<string, any>): { moved: number; kept: string[] } {
  const hooks = generateHooksConfig({ ...DEFAULT_INIT_OPTIONS.hooks, stop: true });
  const reference = [
    ...Object.values(hooks as Record<string, { hooks: { command: string }[] }[]>).flatMap(
      (groups) => groups.flatMap((g) => g.hooks),
    ),
    generateStatusLineConfig(DEFAULT_INIT_OPTIONS) as { command: string },
  ];
  const current = new Map(reference.map((h) => [callOf(h.command), h.command]));

  let moved = 0;
  const kept: string[] = [];
  const move = (entry: Entry | undefined, label: string | undefined) => {
    const command = entry?.command;
    if (typeof command !== 'string') return;
    const id = callOf(command);
    let next = id === undefined ? undefined : (current.get(id) ?? retired(command));
    if (!entry || !next || command === next) return;
    if (!GENERATED.some((form) => form.test(command))) {
      if (label && !command.includes('.monomind/node-path')) kept.push(`${label}: ${id}`);
      return;
    }
    const optIn = new RegExp(OPT_IN).exec(command)?.[0];
    if (optIn) next = next.replace(KG_DISTILL_GUARD, () => optIn);
    entry.command = next;
    moved++;
  };

  for (const [event, groups] of Object.entries(settings.hooks ?? {})) {
    if (!Array.isArray(groups)) continue;
    for (const group of groups)
      if (Array.isArray(group?.hooks)) for (const entry of group.hooks) move(entry, event);
  }
  move(settings.statusLine, undefined);
  return { moved, kept };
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
    const { moved, kept } = moveSettingsCommands(settings as Record<string, any>);
    if (moved > 0) {
      write(settingsPath, JSON.stringify(settings, null, 2));
      result.settingsUpdated = [
        ...(result.settingsUpdated ?? []),
        `hooks: ${moved} command(s) now find node when PATH has none`,
      ];
    }
    if (kept.length > 0) guard.warnings.push(keptWarning('.claude/settings.json', kept));
  }

  const codexPath = path.join(targetDir, '.codex', 'config.toml');
  const toml = readSmall(codexPath);
  if (toml === undefined) return;
  const { content, kept } = moveCodexCommands(toml);
  if (content !== toml) write(codexPath, content);
  if (kept.length > 0) guard.warnings.push(keptWarning('.codex/config.toml', kept));
}
