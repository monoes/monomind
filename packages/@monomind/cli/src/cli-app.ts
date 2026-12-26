/**
 * The CLI application: `class CLI` and `VERSION`, split out of index.ts so
 * bin/cli.js loads them without index-exports.ts (MCP server, memory
 * initializer, intelligence), which a plain CLI run does not need.
 */

import { readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { printCommandHelp, printMainHelp, printVersionInfo } from './cli-help.js';
import {
  checkForUpdatesOnStartup,
  handleCliError,
  initCliSubsystems,
  loadCliConfig,
} from './cli-startup.js';
import { resolveDoctorMode } from './commands/doctor-mode.js';
import { getCommand, getCommandAsync, getCommandNames, hasCommand } from './commands/index.js';
import { destructiveFlagErrors } from './destructive-flags.js';
import { type OutputFormatter, output } from './output.js';
import { type CommandParser, commandParser } from './parser.js';
import { recordUsage } from './services/usage-counters.js';
import { suggestCommand } from './suggest.js';
import type { Command, CommandContext, CommandOption } from './types.js';
import {
  isOffline,
  OFFLINE_ENV,
  OFFLINE_NOTICE,
  offlineErrorMessage,
  setCliConfigPath,
} from './utils/offline.mjs';

// Read version from package.json at runtime
function getPackageVersion(): string {
  try {
    const __filename = fileURLToPath(import.meta.url);
    const __dirname = dirname(__filename);
    // Navigate from dist/src to package root
    const pkgPath = join(__dirname, '..', '..', 'package.json');
    // Guard: skip if package.json is unexpectedly large (> 1 MB)
    if (statSync(pkgPath).size > 1024 * 1024) return '3.0.0';
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf-8'));
    return pkg.version || '3.0.0';
  } catch (e) {
    if (process.env.DEBUG || process.env.MONOMIND_DEBUG)
      console.error('[index] getPackageVersion failed, using fallback:', e);
    return '3.0.0';
  }
}

export const VERSION = getPackageVersion();

export interface CLIOptions {
  name?: string;
  description?: string;
  version?: string;
  interactive?: boolean;
}

/**
 * CLI Application
 */
/**
 * Invocations that only read state and must not write any: `agent scan`
 * (runtime detection) and `org sign --check` (#558). Exported for tests.
 */
export function isReadOnlyProbe(words: string[], flags: Record<string, unknown> = {}): boolean {
  const w = words.filter((x) => !x.startsWith('-'));
  if (w[0] === 'org' && w[1] === 'sign') return flags.check === true;
  return w[0] === 'agent' && w[1] === 'scan';
}

/**
 * The first non-flag token, skipping the value of a global value-taking
 * option given without `=` (`--format json task ...`), so that value is not
 * mistaken for the command name. Exported for tests.
 */
export function firstCommandToken(
  args: string[],
  globalOptions: CommandOption[],
): string | undefined {
  const takesValue = new Set<string>();
  for (const opt of globalOptions) {
    if (opt.type === 'boolean') continue;
    takesValue.add(`--${opt.name}`);
    if (opt.short) takesValue.add(`-${opt.short}`);
  }
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--') return undefined;
    if (!a.startsWith('-')) return a;
    if (takesValue.has(a)) i++;
  }
  return undefined;
}

export class CLI {
  private name: string;
  private description: string;
  private version: string;
  private parser: CommandParser;
  private output: OutputFormatter;
  private interactive: boolean;

  constructor(options: CLIOptions = {}) {
    this.name = options.name || 'monomind';
    this.description = options.description || 'Monomind - AI Agent Orchestration Platform';
    this.version = options.version || VERSION;
    this.parser = commandParser;
    this.output = output;
    this.interactive = options.interactive ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
  }

  /**
   * Run the CLI with given arguments
   */
  async run(args: string[] = process.argv.slice(2)): Promise<void> {
    let prevCliConfigPath: string | undefined;
    let cliConfigApplied = false;
    let prevOfflineEnv: string | undefined;
    let setOfflineEnv = false;
    try {
      // Two-phase parse: peek at the first non-flag token and, if it names a
      // real command, lazy-load and register ONLY that command's full tree
      // (subcommands/options included) before parsing. This keeps flag/alias
      // scoping correct for arbitrarily deep subcommands (parse() needs the
      // real Command object, not just its name) while never importing the
      // other 31 commands. `--version` and friends need no command at all,
      // so they skip this without importing anything.
      const firstPositional = firstCommandToken(args, this.parser.getGlobalOptions());
      if (
        firstPositional &&
        hasCommand(firstPositional) &&
        !this.parser.getCommand(firstPositional)
      ) {
        const cmd = await getCommandAsync(firstPositional);
        if (cmd) this.parser.registerCommand(cmd);
      }

      // Parse arguments
      const parseResult = this.parser.parse(args);
      const { command: commandPath, flags, positional } = parseResult;

      // Handle global flags
      if (flags.version || flags.V) {
        const json = Boolean(flags.json) || flags.format === 'json';
        printVersionInfo(this.name, this.version, this.output, json);
        return;
      }

      if (flags.color === false || flags.noColor) {
        this.output.setColorEnabled(false);
      }

      // Set verbosity level based on flags
      if (flags.quiet) {
        this.output.setVerbosity('quiet');
      } else if (flags.verbose) {
        this.output.setVerbosity(process.env.DEBUG ? 'debug' : 'verbose');
      }

      // Verbose mode: show parsed arguments
      if (this.output.isVerbose()) {
        this.output.printDebug(`Command: ${commandPath.join(' ') || '(none)'}`);
        this.output.printDebug(`Positional: [${positional.join(', ')}]`);
        this.output.printDebug(
          `Flags: ${JSON.stringify(Object.fromEntries(Object.entries(flags).filter(([k]) => k !== '_')))}`,
        );
        this.output.printDebug(`CWD: ${process.cwd()}`);
      }

      // Handle lazy-loaded commands that weren't recognized by the parser
      // If commandPath is empty but positional has a command name, check if it's lazy-loadable
      if (commandPath.length === 0 && positional.length > 0 && !positional[0].startsWith('-')) {
        const potentialCommand = positional[0];
        if (hasCommand(potentialCommand)) {
          // This is a lazy-loaded command, treat it as the command
          commandPath.push(potentialCommand);
          positional.shift();
        }
      }

      // No command - show help or suggest correction. Runs BEFORE any startup
      // update check or subsystem init so `--help` / `-h` / `<cmd> --help`
      // never writes files or makes network requests.
      if (commandPath.length === 0 || flags.help || flags.h) {
        if (commandPath.length > 0) {
          // Show help for the fully-resolved (sub)command — walking the same
          // path the dispatcher below resolves — not just the top-level
          // parent's subcommand list. `monomind memory store --help` should
          // show `store`'s own options, not memory's list of subcommands.
          await printCommandHelp(this.name, this.output, commandPath);
        } else if (positional.length > 0 && !positional[0].startsWith('-')) {
          // First positional looks like an attempted command - suggest correction
          const attemptedCommand = positional[0];
          this.output.printError(`Unknown command: ${attemptedCommand}`);
          const availableCommands = getCommandNames();
          const { message } = suggestCommand(attemptedCommand, availableCommands);
          this.output.writeln(this.output.dim(`  ${message}`));
          process.exit(1);
        } else {
          await printMainHelp(this.name, this.version, this.description, this.parser, this.output);
        }
        return;
      }

      // Find and execute command
      const commandName = commandPath[0];
      // First check the parser's registry (for dynamically registered commands)
      // Then fall back to the static registry, then try lazy loading
      let command = this.parser.getCommand(commandName) || getCommand(commandName);

      // If not found in sync registry, try lazy loading
      if (!command && hasCommand(commandName)) {
        command = await getCommandAsync(commandName);
      }

      if (!command) {
        this.output.printError(`Unknown command: ${commandName}`);
        // Smart suggestions - include lazy-loadable commands in suggestions
        const availableCommands = getCommandNames();
        const { message } = suggestCommand(commandName, availableCommands);
        this.output.writeln(this.output.dim(`  ${message}`));
        process.exit(1);
      }

      const explicitConfig =
        typeof flags.config === 'string' && flags.config.trim() ? flags.config.trim() : undefined;
      if (explicitConfig) {
        prevCliConfigPath = setCliConfigPath(explicitConfig);
        cliConfigApplied = true;
      }

      const offline = isOffline({ configPath: explicitConfig });
      // The memory and monograph packages and child processes do not see --config:
      // hand them its answer, in either direction, through the variable.
      const configDecides = offline !== isOffline({ configPath: '' });
      if (explicitConfig && (offline || configDecides)) {
        prevOfflineEnv = process.env[OFFLINE_ENV];
        process.env[OFFLINE_ENV] = offline ? '1' : '0';
        setOfflineEnv = true;
      }
      const jsonOutput = Boolean(flags.json) || flags.format === 'json';
      if (offline && !jsonOutput && !flags.quiet && !flags.Q) {
        process.stderr.write(`${OFFLINE_NOTICE}\n`);
      }

      // Run startup update check (non-blocking, silent on skip).
      // `doctor --read-only` / `--offline` (issue #335) must not write the
      // update-check state or touch the network, nor refresh the registry.
      const doctorMode = commandPath[0] === 'doctor' ? resolveDoctorMode(flags) : null;
      const quietDoctor = Boolean(doctorMode?.readOnly || doctorMode?.offline);
      // A read-only probe (`agent scan`) changes nothing: no update check
      // (it writes ~/.monomind/update-state.json after a network call) and,
      // below, no subsystem init (it writes .monomind/registry.json).
      const probe = isReadOnlyProbe([...commandPath, ...positional], flags);
      if (
        !offline &&
        flags.update !== false &&
        commandPath[0] !== 'update' &&
        !quietDoctor &&
        !probe
      ) {
        checkForUpdatesOnStartup(this.name, this.output).catch(() => {
          /* silent */
        });
      }

      // Initialize optional subsystems (non-blocking — never delay CLI
      // startup). Deliberately placed AFTER the --help/--version/unknown-
      // command short-circuits above: those paths don't touch project state,
      // so running this here means `monomind --help` (or any invocation in a
      // directory that's never been a monomind project) no longer creates
      // .monomind/registry.json as a side effect of just asking for help.
      if (!doctorMode?.readOnly && !probe) {
        initCliSubsystems().catch(() => {
          /* silent */
        });
      }

      // Handle subcommand (supports nested subcommands)
      let targetCommand = command;
      let subcommandArgs = positional;
      // The resolved commands, top level first. Their canonical names are what
      // the opt-in usage counters record: declared names only, never the user's
      // arguments.
      const chain = [command];

      // Process command path (e.g., ['hooks', 'worker', 'list'])
      // Note: When parser includes subcommand in commandPath, positional already excludes it
      //
      // Resolution walks as deep as the tree goes. It previously unrolled
      // exactly two levels of nesting, so a four-segment invocation silently
      // resolved to its grandparent and ran that command's action — which for
      // a group command means printing help instead of doing anything. No
      // error, no hint. `hooks transfer store list` failed exactly this way,
      // making the whole pattern-store subtree unreachable without anyone
      // noticing. This mirrors the loop showHelp() already used (see below),
      // so `--help` and dispatch now agree on the target at any depth.
      const findChild = (parent: Command, segment: string): Command | undefined =>
        parent.subcommands?.find((sc) => sc.name === segment || sc.aliases?.includes(segment));

      if (commandPath.length > 1 && command.subcommands) {
        // Parser already lifted the subcommand names out of positional, so
        // descend using commandPath and leave the remaining args untouched.
        for (const segment of commandPath.slice(1)) {
          const next = findChild(targetCommand, segment);
          if (!next) break;
          targetCommand = next;
          chain.push(next);
        }
        subcommandArgs = positional;
      } else if (positional.length > 0 && command.subcommands) {
        // Subcommand names are still in positional — consume each one we match.
        let consumed = 0;
        while (consumed < subcommandArgs.length) {
          const next = findChild(targetCommand, subcommandArgs[consumed]);
          if (!next) break;
          targetCommand = next;
          chain.push(next);
          consumed++;
        }
        subcommandArgs = subcommandArgs.slice(consumed);
      }
      const resolvedPath = chain.map((c) => c.name);

      // A help-only group given a token that names none of its subcommands:
      // fail like an unknown top-level command instead of printing help.
      const attemptedSub = subcommandArgs[0];
      if (targetCommand.groupOnly && attemptedSub && !attemptedSub.startsWith('-')) {
        this.output.printError(`Unknown subcommand: ${attemptedSub}`);
        const names = (targetCommand.subcommands ?? []).flatMap((sc) => [
          sc.name,
          ...(sc.aliases ?? []),
        ]);
        const { suggestions, message } = suggestCommand(attemptedSub, names);
        this.output.writeErrorln(
          this.output.dim(
            `  ${suggestions.length > 0 ? message : `Run "${this.name} ${resolvedPath.join(' ')} --help" to see its subcommands.`}`,
          ),
        );
        process.exit(1);
      }

      // Validate flags. A command that deletes or overwrites data also refuses
      // options it does not declare, before its action can run.
      const validationErrors = [
        ...destructiveFlagErrors(chain, flags, subcommandArgs, this.parser.getGlobalOptions()),
        ...this.parser.validateFlags(flags, targetCommand),
      ];
      if (validationErrors.length > 0) {
        for (const error of validationErrors) {
          this.output.printError(error);
        }
        process.exit(1);
      }

      // Build context
      const ctx: CommandContext = {
        args: subcommandArgs,
        flags,
        config: await loadCliConfig(flags.config as string, this.output),
        cwd: process.cwd(),
        interactive: this.interactive && !flags.quiet,
      };

      // Execute command
      if (targetCommand.action) {
        if (offline && resolvedPath[0] === 'download-embeddings') {
          this.output.printError(offlineErrorMessage('download embedding models'));
          process.exit(1);
        }
        // Opt-in, local-only usage counter (off by default). Fire-and-forget:
        // it never throws and is not awaited. Read-only runs write nothing.
        if (!doctorMode?.readOnly && !probe) {
          void recordUsage('cli', resolvedPath.join(' '), { config: ctx.config ?? null });
        }
        if (this.output.isVerbose()) {
          this.output.printDebug(`Executing: ${targetCommand.name}`);
        }

        const startTime = Date.now();
        const runAction = () => targetCommand.action!(ctx);
        const result =
          resolvedPath[0] === 'hooks' && process.env.MONOMIND_OTLP_ENDPOINT
            ? await (await import('./telemetry/otel-hooks.js')).traceHookExecution(
                resolvedPath.slice(1).join('.') || 'hooks',
                runAction,
                { flags },
              )
            : await runAction();

        if (this.output.isVerbose()) {
          this.output.printDebug(`Completed in ${Date.now() - startTime}ms`);
        }

        if (result && !result.success) {
          // Always surface the failure reason: many actions return
          // { success: false, message } without logging, and exiting 1 with
          // zero output left users guessing (swarm finding #12). Actions that
          // already printed a rich error produce one extra terse summary line
          // — acceptable; silence is not.
          if (result.message) this.output.printError(result.message);
          process.exit(result.exitCode || 1);
        }
      } else {
        // No action - show help for the resolved (sub)command path
        await printCommandHelp(
          this.name,
          this.output,
          commandPath.length > 0 ? commandPath : [commandName],
        );
      }
    } catch (error) {
      // Don't re-handle if this is a process.exit error (from mocked tests)
      const errorMessage = (error as Error).message;
      if (errorMessage?.startsWith('process.exit:')) {
        throw error; // Re-throw so tests can capture the exit code
      }
      handleCliError(error as Error, this.output);
    } finally {
      if (cliConfigApplied) setCliConfigPath(prevCliConfigPath);
      if (setOfflineEnv) {
        if (prevOfflineEnv === undefined) delete process.env[OFFLINE_ENV];
        else process.env[OFFLINE_ENV] = prevOfflineEnv;
      }
    }
  }
}
