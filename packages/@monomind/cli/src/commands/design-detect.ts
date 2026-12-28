/**
 * CLI Design Detect Command
 * Thin wrapper around the bundled @monoes/monodesign anti-pattern detector
 *
 * github.com/monoes/monomind
 */

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureManagedChrome } from '../browser/managed-chrome.js';
import { output } from '../output.js';
import type { Command, CommandContext, CommandResult } from '../types.js';
import { paletteSubcommand } from './design-palette.js';

// ─── Result Types ────────────────────────────────────────────────────────────

export interface DesignAntiPattern {
  id: string;
  name: string;
  category: string;
  file?: string;
  line?: number;
}

export interface DesignDetectResult {
  patterns: DesignAntiPattern[];
  count: number;
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

/**
 * Resolve the bundled monodesign CLI entry (cli/bin/cli.js) from the
 * @monoes/monodesign package. Falls back to the monorepo sibling layout when
 * running from a source checkout without installed workspace links.
 */
export function resolveMonodesignCli(): string | null {
  // 1. Normal resolution through the package's "./engine" export.
  try {
    const require = createRequire(import.meta.url);
    const enginePath = require.resolve('@monoes/monodesign/engine');
    const binPath = join(dirname(enginePath), '..', 'bin', 'cli.js');
    if (existsSync(binPath)) return binPath;
  } catch {
    // fall through to monorepo-relative lookup
  }

  // 2. Monorepo layout: packages/@monomind/cli/{src|dist/src}/commands/ → packages/@monoes/monodesign
  const here = dirname(fileURLToPath(import.meta.url));
  for (const toCliRoot of ['../..', '../../..']) {
    // <cli root>/../../@monoes/monodesign = packages/@monoes/monodesign
    const candidate = join(
      here,
      toCliRoot,
      '..',
      '..',
      '@monoes',
      'monodesign',
      'cli',
      'bin',
      'cli.js',
    );
    if (existsSync(candidate)) return candidate;
  }

  return null;
}

function runMonodesign(cliPath: string, args: string[], env?: NodeJS.ProcessEnv): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      env,
      stdio: 'inherit',
      shell: false,
    });

    child.on('error', (err) => {
      output.printError(`Failed to run the monodesign detector: ${err.message}`);
      resolve(1);
    });

    child.on('close', (code) => {
      resolve(code ?? 0);
    });
  });
}

/**
 * A URL scan needs a browser. #428 dropped the Chrome that puppeteer used to
 * download at install time, so without an installed one, fetch monomind's
 * own and point the detector's monobrowse driver at it. Undefined (inherit the
 * environment) when a browser is installed or the download is not possible;
 * the detector then reports what is missing itself.
 */
export async function urlScanEnv(): Promise<NodeJS.ProcessEnv | undefined> {
  const { findChrome } = await import('@monoes/monobrowse');
  try {
    findChrome();
    return undefined;
  } catch {
    // no installed browser
  }
  try {
    return { ...process.env, MONOBROWSE_CHROME_PATH: await ensureManagedChrome() };
  } catch (err) {
    // stderr: with --json, stdout carries only the detector's document.
    output.writeErrorln(output.warning((err as Error).message));
    return undefined;
  }
}

function printEngineMissing(): void {
  output.writeln();
  output.writeln(output.warning('The bundled monodesign detection engine could not be found.'));
  output.writeln();
  output.writeln('The detector ships with @monoes/monodesign. Reinstall monomind to restore it:');
  output.writeln(
    output.dim('  npm install -g monomind   # or: pnpm install (in a monomind checkout)'),
  );
  output.writeln();
}

// ─── detect subcommand ────────────────────────────────────────────────────────

const detectSubcommand: Command = {
  name: 'detect',
  description: 'Detect design anti-patterns in HTML/CSS files using the bundled monodesign engine',
  options: [
    {
      name: 'target',
      short: 't',
      type: 'string',
      // No default: a parser default would shadow the positional target (#520).
      description: 'File, directory or URL to scan (default: the positional target, else .)',
    },
    {
      name: 'json',
      type: 'boolean',
      description: 'Output results as JSON',
    },
    {
      name: 'no-group',
      type: 'boolean',
      description: 'List every occurrence instead of one line per unique (rule, snippet)',
    },
    {
      name: 'include-unverified',
      type: 'boolean',
      description:
        'Also report contrast checks the static analyser cannot verify (translucent colours, overlays, gradients)',
    },
    {
      name: 'no-config',
      type: 'boolean',
      description:
        'Do not apply project config, detector ignores, inline ignore comments, or DESIGN.md',
    },
  ],
  examples: [
    { command: 'monomind design detect', description: 'Detect anti-patterns in current directory' },
    { command: 'monomind design detect -t ./src', description: 'Detect anti-patterns in ./src' },
    { command: 'monomind design detect --json', description: 'Machine-readable JSON output' },
  ],
  action: async (ctx: CommandContext): Promise<CommandResult> => {
    const target = (ctx.flags.target as string) || ctx.args[0] || '.';
    const jsonOutput = ctx.flags.json as boolean;

    if (!jsonOutput) {
      output.writeln();
      output.writeln(output.bold('Design Anti-Pattern Detection'));
      output.writeln(output.dim('─'.repeat(50)));
    }

    const cliPath = resolveMonodesignCli();
    if (!cliPath) {
      if (!jsonOutput) printEngineMissing();
      return { success: false, message: 'monodesign detection engine not found' };
    }

    if (!jsonOutput) {
      output.writeln(output.dim(`Scanning: ${target}`));
      output.writeln();
    }

    const forwardArgs: string[] = ['detect', target];
    if (jsonOutput) forwardArgs.push('--json');
    if (ctx.flags['no-group']) forwardArgs.push('--no-group');
    if (ctx.flags['include-unverified']) forwardArgs.push('--include-unverified');
    if (ctx.flags['no-config']) forwardArgs.push('--no-config');

    const env = /^https?:\/\//i.test(target) ? await urlScanEnv() : undefined;
    const exitCode = await runMonodesign(cliPath, forwardArgs, env);

    return { success: exitCode === 0, exitCode };
  },
};

// ─── fix subcommand ───────────────────────────────────────────────────────────

const fixSubcommand: Command = {
  name: 'fix',
  description: 'Auto-fix design anti-patterns with a safe deterministic codemod, where one exists',
  options: [
    {
      name: 'target',
      short: 't',
      type: 'string',
      // No default: a parser default would shadow the positional target (#520).
      description: 'File or directory to fix (default: the positional target, else .)',
    },
    {
      name: 'dry-run',
      type: 'boolean',
      description: 'Print unified diffs of would-be changes; write nothing',
    },
    {
      name: 'json',
      type: 'boolean',
      description: 'Output the fix report as JSON',
    },
    {
      name: 'rule',
      type: 'string',
      description: 'Only fix the given rule ids (comma-separated)',
    },
  ],
  examples: [
    {
      command: 'monomind design fix',
      description: 'Auto-fix anti-patterns in the current directory',
    },
    {
      command: 'monomind design fix -t ./src --dry-run',
      description: 'Preview fixes without writing',
    },
    {
      command: 'monomind design fix --rule tight-leading,tiny-text',
      description: 'Fix only specific rules',
    },
  ],
  action: async (ctx: CommandContext): Promise<CommandResult> => {
    const target = (ctx.flags.target as string) || ctx.args[0] || '.';
    const dryRun = ctx.flags['dry-run'] as boolean;
    const jsonOutput = ctx.flags.json as boolean;
    const rule = ctx.flags.rule as string | undefined;

    if (!jsonOutput) {
      output.writeln();
      output.writeln(output.bold('Design Anti-Pattern Auto-Fix'));
      output.writeln(output.dim('─'.repeat(50)));
    }

    const cliPath = resolveMonodesignCli();
    if (!cliPath) {
      if (!jsonOutput) printEngineMissing();
      return { success: false, message: 'monodesign detection engine not found' };
    }

    if (!jsonOutput) {
      output.writeln(output.dim(`Fixing: ${target}${dryRun ? ' (dry run)' : ''}`));
      output.writeln();
    }

    const forwardArgs: string[] = ['fix', target];
    if (dryRun) forwardArgs.push('--dry-run');
    if (jsonOutput) forwardArgs.push('--json');
    if (rule) forwardArgs.push('--rule', rule);

    const exitCode = await runMonodesign(cliPath, forwardArgs);

    return { success: exitCode === 0, exitCode };
  },
};

// ─── ignores subcommand ───────────────────────────────────────────────────────

const ignoresSubcommand: Command = {
  name: 'ignores',
  description: 'Manage monodesign detector ignore rules, files, and values',
  examples: [
    { command: 'monomind design ignores list', description: 'Show current ignore configuration' },
    {
      command: 'monomind design ignores add-rule <rule-id>',
      description: 'Ignore a detector rule project-wide',
    },
    {
      command: 'monomind design ignores add-file <path>',
      description: 'Exclude a file from detection',
    },
    {
      command: 'monomind design ignores remove-rule <rule-id>',
      description: 'Re-enable an ignored rule',
    },
  ],
  action: async (ctx: CommandContext): Promise<CommandResult> => {
    const cliPath = resolveMonodesignCli();
    if (!cliPath) {
      printEngineMissing();
      return { success: false, message: 'monodesign detection engine not found' };
    }

    const exitCode = await runMonodesign(cliPath, ['ignores', ...ctx.args]);
    return { success: exitCode === 0, exitCode };
  },
};

// ─── Main design command ──────────────────────────────────────────────────────

export const designCommand: Command = {
  name: 'design',
  description:
    'Design tooling: anti-pattern detection, OKLCH palette seeding, and design quality checks',
  subcommands: [detectSubcommand, fixSubcommand, ignoresSubcommand, paletteSubcommand],
  examples: [
    { command: 'monomind design detect', description: 'Detect design anti-patterns' },
    { command: 'monomind design detect -t ./src --json', description: 'JSON output for CI' },
    { command: 'monomind design fix -t ./src --dry-run', description: 'Preview safe auto-fixes' },
    { command: 'monomind design ignores list', description: 'Manage detector ignore rules' },
    { command: 'monomind design palette', description: 'Pick an OKLCH brand seed color' },
    {
      command: 'monomind design palette --from "my-product"',
      description: 'Deterministic seed from product name',
    },
  ],
  action: async (): Promise<CommandResult> => {
    output.writeln();
    output.writeln(output.bold('Monomind Design Tools'));
    output.writeln(
      output.dim('Anti-pattern detection, OKLCH palette seeding, and design quality checks'),
    );
    output.writeln();
    output.writeln('Subcommands:');
    output.printList([
      'detect   - Detect design anti-patterns (bundled monodesign engine)',
      'fix      - Auto-fix anti-patterns with a safe deterministic codemod, where one exists',
      'ignores  - Manage detector ignore rules, files, and values',
      'palette  - OKLCH brand seed — returns anchor color + mood + composition strategy',
    ]);
    output.writeln();
    output.writeln('Use --help with subcommands for more info');
    output.writeln();
    output.writeln(output.dim('github.com/monoes/monomind'));
    return { success: true };
  },
};

export default designCommand;
