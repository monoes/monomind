/**
 * Strict flags for commands that delete or overwrite data, or that start or
 * resume agent work or approve actions.
 *
 * The parser accepts unknown flags, so `doc remove x --dry-run` removed x and
 * `org run x --dryrun` started a billed run. For the commands listed here an
 * option they do not declare is an error, raised before the action runs:
 * nothing is changed. `--dry-run` therefore either works (the command declares
 * it) or is refused.
 *
 * Add a command here when it does one of those things, and declare every flag
 * its action reads. `agent exec` keeps its own error protocol and is
 * deliberately not listed; `org sign` checks its own flags. `mcp start` is
 * left lenient: editors launch it from hand-written config.
 *
 * @module v1/cli/destructive-flags
 */

import type { Command, CommandOption, ParsedFlags } from './types.js';

/** Canonical command paths (names, not aliases). */
export const DESTRUCTIVE_COMMANDS: ReadonlySet<string> = new Set([
  'agent stop',
  'browse platform disconnect',
  'browse state',
  'catalog',
  'cleanup',
  'config export',
  'config import',
  'config init',
  'config providers',
  'config reset',
  'config set',
  'decision providers configure',
  'decision providers remove',
  'design fix',
  'design ignores',
  'doc export',
  'doc gc',
  'doc import',
  'doc ingest',
  'doc reconcile',
  'doc remove',
  'doc watch add',
  'doc watch check',
  'doc watch remove',
  'doctor',
  'guidance setup',
  'hooks intelligence',
  'hooks intelligence export',
  'hooks intelligence import',
  'hooks intelligence optimize',
  'init',
  'init hooks',
  'init quickstart',
  'init skills',
  'init upgrade',
  'init wizard',
  'mcp exec',
  'mcp restart',
  'mcp stop',
  'mcp toggle',
  'memory backfill',
  'memory cleanup',
  'memory configure',
  'memory delete',
  'memory edit',
  'memory export',
  'memory import',
  'memory init',
  'memory kg-cleanup',
  'memory relink',
  'memory store',
  'mesh inbox',
  'org answer',
  'org approve',
  'org approve-paths',
  'org create',
  'org delete',
  'org deny',
  'org drill-grant',
  'org gate-approve',
  'org gate-reject',
  'org mark-complete',
  'org memory',
  'org migrate',
  'org resume',
  'org resume-from',
  'org role set-access',
  'org run',
  'org serve',
  'org skills',
  'org supervisor',
  'org test-loop',
  'packs add',
  'packs remove',
  'platforms install',
  'platforms setup',
  'platforms uninstall',
  'platforms upgrade',
  'providers configure',
  'providers remove',
  'route export',
  'route import',
  'route reset',
  'security audit',
  'security scan',
  'session delete',
  'session restore',
  'session save',
  'start restart',
  'start stop',
  'task cancel',
  'ui logout',
  'update all',
  'update clear-cache',
  'update history',
  'update rollback',
]);

/** A flag typed (or pasted) with an em or en dash; file names do not match. */
const TYPOGRAPHIC_FLAG = /^[\u2012-\u2015\u2212]-?[a-z][a-z-]*(=.*)?$/i;

const camel = (key: string): string => key.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
const kebab = (key: string): string => key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);

/**
 * Why a command listed above must not run with these arguments; empty for any
 * other command and for arguments it recognises.
 *
 * @param chain - the resolved commands, top level first, target last
 */
export function destructiveFlagErrors(
  chain: Command[],
  flags: ParsedFlags,
  args: string[],
  globalOptions: CommandOption[],
): string[] {
  const path = chain.map((c) => c.name).join(' ');
  const target = chain[chain.length - 1];
  if (!target || !DESTRUCTIVE_COMMANDS.has(path)) return [];

  const options = [...globalOptions, ...(target.options ?? [])];
  const known = new Set<string>(['_', ...options.flatMap((o) => [o.name, camel(o.name)])]);
  // A parent's defaults are applied when a flag sits between it and the
  // subcommand; only a value the user could not have changed is let through.
  const parentDefault = (key: string): boolean =>
    chain
      .slice(0, -1)
      .some((c) =>
        c.options?.some(
          (o) =>
            camel(o.name) === camel(key) && o.default !== undefined && o.default === flags[key],
        ),
      );

  const unknown = new Set<string>();
  for (const key of Object.keys(flags)) {
    if (known.has(key) || parentDefault(key)) continue;
    unknown.add(key.length === 1 ? `-${key}` : `--${kebab(key)}`);
  }
  for (const arg of args) if (TYPOGRAPHIC_FLAG.test(arg)) unknown.add(arg);

  const refusal = `Nothing was changed. See "monomind ${path} --help".`;
  const errors = [...unknown].map((flag) =>
    flag === '--dry-run' || flag === '--dryRun'
      ? `"monomind ${path}" has no --dry-run. ${refusal}`
      : `Unknown option for "monomind ${path}": ${flag}. ${refusal}`,
  );

  // `--dry-run=yes` is the string "yes", which `=== true` reads as false.
  for (const opt of options) {
    const value = flags[camel(opt.name)];
    if (opt.type !== 'boolean' || value === undefined || typeof value === 'boolean') continue;
    if (value === opt.default) continue; // some options declare 'false' as a string
    errors.push(`--${opt.name} takes true or false, not "${String(value)}". ${refusal}`);
  }
  return errors;
}
