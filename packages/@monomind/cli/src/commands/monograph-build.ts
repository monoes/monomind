import { resolve } from 'node:path';
import { output, type Spinner } from '../output.js';
import type { Command, CommandContext, CommandResult } from '../types.js';
import {
  diagnoseMonographNativeError,
  formatNativeDiagnosis,
  planAutoRebuild,
  runNativeRebuild,
} from '../utils/native-binding.js';
import { formatErrorWithCause } from '../utils/native-error.js';
import { isOffline, offlineErrorMessage } from '../utils/offline.mjs';
import { readStoredCompilerResolution, readStoredScope, walkDocs } from './monograph-shared.js';
import { printStats } from './monograph-stats.js';

// ── build subcommand ──────────────────────────────────────────────────────────

export const buildCommand: Command = {
  name: 'build',
  description: 'Build the knowledge graph from code, docs (md/txt/rst), and PDFs',
  options: [
    { name: 'path', short: 'p', type: 'string', description: 'Root path to index (default: cwd)' },
    {
      name: 'code-only',
      type: 'boolean',
      description:
        'Index only code files and remove documents from the index. The choice is remembered for this project (--no-code-only indexes documents again)',
    },
    {
      name: 'llm',
      type: 'boolean',
      description: 'Enable Claude-powered semantic extraction (uses Claude Code CLI)',
    },
    {
      name: 'llm-sections',
      type: 'number',
      description: 'Max sections to enrich with LLM (default 50)',
      default: '50',
    },
    {
      name: 'force',
      short: 'f',
      type: 'boolean',
      description: 'Rebuild even when nothing changed (an unchanged repository is skipped)',
    },
    {
      name: 'tool-assets',
      type: 'boolean',
      description:
        'Also index tool-managed assets (.pi/ and the Agent/Skill definitions under .claude/). Off by default; the choice is remembered for this project (--no-tool-assets turns it off)',
    },
    {
      name: 'compiler',
      type: 'boolean',
      description:
        'Run optional TypeScript compiler pass after tree-sitter to confirm and add TS/JS CALLS/REFERENCES edges without deleting heuristic edges (requires typescript; off by default; remembered per project, --no-compiler turns it off; ~2.48 GB peak process-tree memory vs ~1.05 GB off on this repo including the native TS child, wall time ~43s vs ~24s)',
    },
    {
      name: 'report-path',
      type: 'string',
      description:
        'Where to write GRAPH_REPORT.md, relative to the indexed path (default: .monomind/GRAPH_REPORT.md; env MONOGRAPH_REPORT_PATH)',
    },
  ],
  examples: [
    { command: 'monomind monograph build', description: 'Index code + all documents' },
    {
      command: 'monomind monograph build --llm',
      description: 'Also extract semantic relationships with Claude',
    },
    { command: 'monomind monograph build --code-only', description: 'Code only, drop docs' },
    { command: 'monomind monograph build -p ./docs', description: 'Index a specific path' },
    {
      command: 'monomind monograph build --report-path GRAPH_REPORT.md',
      description: 'Write the report to the repo root (the old location)',
    },
  ],
  action: async (ctx: CommandContext): Promise<CommandResult> => {
    const root = resolve((ctx.flags.path as string | undefined) ?? process.cwd());
    // Unstated keeps the stored scope (#871): `true` removes documents.
    const codeOnlyFlag =
      typeof ctx.flags['code-only'] === 'boolean' ? ctx.flags['code-only'] : undefined;
    const force = ctx.flags.force === true;
    const compilerFlag = typeof ctx.flags.compiler === 'boolean' ? ctx.flags.compiler : undefined;
    const reportPath = (ctx.flags['report-path'] as string | undefined) || undefined;
    const toolAssets =
      typeof ctx.flags['tool-assets'] === 'boolean' ? ctx.flags['tool-assets'] : undefined;
    const llmFlag = ctx.flags.llm === true;
    if (llmFlag && isOffline()) {
      const message = offlineErrorMessage('run monograph build --llm');
      output.printError(message);
      return { success: false, exitCode: 1, message };
    }
    const llmSections = parseInt((ctx.flags['llm-sections'] as string) || '50', 10);
    const { isClaudeCodeAvailable } = await import('../routing/llm-caller.js');
    const claudeAvailable = isClaudeCodeAvailable();
    const llmMaxSections = llmFlag && claudeAvailable ? llmSections : 0;

    if (llmFlag && !claudeAvailable) {
      output.printWarning('--llm passed but Claude Code CLI not found — LLM extraction disabled');
    }

    const codeOnly = codeOnlyFlag ?? (await readStoredScope(root)) === 'code';
    const kept =
      codeOnly && codeOnlyFlag === undefined
        ? ' (stored scope; --no-code-only indexes documents)'
        : '';

    const compilerEnabled = compilerFlag ?? (await readStoredCompilerResolution(root)) === true;
    const compilerKept =
      compilerEnabled && compilerFlag === undefined
        ? ' (stored setting; --no-compiler turns it off)'
        : ' (opt-in)';

    output.writeln();
    output.writeln(output.bold('Monograph — Knowledge Graph Build'));
    output.writeln(output.dim('─'.repeat(60)));
    output.writeln(`  Path    : ${root}`);
    output.writeln(`  Mode    : ${codeOnly ? 'Code only' : 'Code + Documents + PDFs'}${kept}`);
    if (compilerEnabled) {
      output.writeln(`  Compiler: TypeScript API${compilerKept}`);
    }
    if (llmMaxSections > 0) {
      output.writeln(`  Claude  : Enriching up to ${llmMaxSections} sections`);
    }
    output.writeln();

    // Pre-scan to show what will be indexed
    if (!codeOnly) {
      const docs = await walkDocs(root, []);
      const byExt = new Map<string, number>();
      for (const { ext } of docs) byExt.set(ext, (byExt.get(ext) ?? 0) + 1);
      if (docs.length > 0) {
        output.writeln(output.dim(`  Found ${docs.length} document files:`));
        for (const [ext, count] of [...byExt.entries()].sort()) {
          output.writeln(output.dim(`    ${ext.padEnd(6)} ${count} files`));
        }
        output.writeln();
      }
    }

    const spinner = output.createSpinner({ text: 'Building knowledge graph…', spinner: 'dots' });
    spinner.start();

    const startTime = Date.now();
    const progressLines: string[] = [];

    const runBuild = async () => {
      const { buildAsync } = await import('@monoes/monograph');
      return buildAsync(root, {
        codeOnly: codeOnlyFlag,
        // Re-reads only what changed where that equals a full build (--force never syncs).
        sync: true,
        force,
        includeToolAssets: toolAssets,
        compilerResolution: compilerFlag,
        llmMaxSections,
        reportPath,
        onProgress: (p: { phase: string; message?: string }) => {
          const msg = `[${p.phase}] ${p.message ?? ''}`;
          progressLines.push(msg);
          spinner.setText(msg.slice(0, 60));
        },
      });
    };

    // Set once the native diagnosis has already been printed, so the outer
    // handler reports the failure without repeating the whole block.
    let nativeAlreadyReported = false;

    try {
      let outcome: Awaited<ReturnType<typeof runBuild>> | undefined;
      try {
        outcome = await runBuild();
      } catch (err) {
        // A native-addon load failure is not a build error — it means the
        // better-sqlite3 binary on disk doesn't match this Node. Report it
        // precisely and repair it where it lives, instead of dumping a raw ABI
        // error the user can't act on (issue #231).
        const recovered = await recoverFromNativeFailure(err, spinner);
        if (recovered !== 'not-native') nativeAlreadyReported = true;
        throw err;
      }

      if (outcome?.status === 'skipped' && outcome.reason === 'locked') {
        spinner.fail('Not built');
        output.printError(`${outcome.message}. The graph was not built; run this again later.`);
        return { success: false, exitCode: 1 };
      }

      const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
      if (outcome?.status === 'skipped') {
        spinner.succeed(`${outcome.message} (${elapsed}s). --force rebuilds.`);
        return { success: true };
      }
      spinner.succeed(`Build complete in ${elapsed}s`);

      // Show per-phase summary
      output.writeln();
      output.writeln(output.bold('  Build phases:'));
      for (const line of progressLines) {
        output.writeln(output.dim(`    ${line}`));
      }

      // Show graph stats
      output.writeln();
      await printStats(root);

      return { success: true };
    } catch (err) {
      spinner.fail('Build failed');
      if (!nativeAlreadyReported) output.printError(formatErrorWithCause(err));
      return { success: false, exitCode: 1 };
    }
  },
};

/**
 * On a native-binding failure, report exactly what is wrong and — when it is safe
 * (the install tree is writable, the user hasn't opted out) — rebuild the module
 * once in the directory that actually owns it. Never degrades silently: every
 * branch prints what happened and what to do next.
 */
type NativeRecovery = 'not-native' | 'unfixed' | 'rebuilt';

async function recoverFromNativeFailure(err: unknown, spinner: Spinner): Promise<NativeRecovery> {
  const diag = diagnoseMonographNativeError(err);
  if (
    diag.status !== 'abi-mismatch' &&
    diag.status !== 'missing-binary' &&
    diag.status !== 'node-version'
  ) {
    return 'not-native';
  }

  spinner.stop();
  output.writeln();
  output.printWarning(formatNativeDiagnosis(diag));

  const decision = planAutoRebuild(diag, {
    disabled: process.env.MONOMIND_NO_NATIVE_REBUILD === '1',
  });
  if (!decision.attempt) {
    output.writeln(output.dim(`  Not rebuilding automatically: ${decision.reason}.`));
    return 'unfixed';
  }

  output.writeln(
    output.dim(`  Rebuilding ${diag.module} in ${decision.reason.replace(/^rebuilding in /, '')}…`),
  );
  const result = runNativeRebuild(diag);
  if (!result.ok) {
    output.printWarning(`Automatic rebuild failed — run it yourself:\n  ${result.command}`);
    if (result.output) output.writeln(output.dim(result.output.split('\n').slice(-10).join('\n')));
    return 'unfixed';
  }
  output.writeln(output.dim(`  Rebuilt via: ${result.command}`));
  // Deliberately not retrying in this process: once Node has tried and failed to
  // dlopen an addon, loading the replacement in the same process is unsafe — it
  // reports "Module did not self-register" at best and segfaults at worst. The
  // binary is fixed; a fresh process picks it up.
  output.printWarning(`${diag.module} has been rebuilt. Re-run this command to use it.`);
  return 'rebuilt';
}
