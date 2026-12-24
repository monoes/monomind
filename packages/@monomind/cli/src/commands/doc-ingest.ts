import * as path from 'node:path';
import { unembeddedWarning } from '../knowledge/search-method.js';
import { getProjectRoot } from '../memory/memory-bridge.js';
import { output } from '../output.js';
import type { Command, CommandContext, CommandResult } from '../types.js';
import { createIngestProgress } from './doc-ingest-progress.js';
import { reportSweep } from './doc-ingest-report.js';

export const ingestCommand: Command = {
  name: 'ingest',
  description: 'Ingest documents into the knowledge base',
  options: [
    {
      name: 'scope',
      short: 's',
      description:
        'Knowledge scope (default: shared; auto-routes to global for paths outside the project)',
      type: 'string',
    },
    {
      name: 'global',
      short: 'g',
      description: 'Ingest into the personal cross-project global brain (~/.monomind/global-brain)',
      type: 'boolean',
    },
    {
      name: 'embedder',
      description:
        'Deprecated, has no effect: the knowledge base always embeds with the memory bridge\'s model, so every stored and searched vector shares one model. "minilm" (the legacy default) means that same model; any other value is ignored with a warning',
      type: 'string',
    },
    {
      name: 'threads',
      description:
        'CPU threads per embedding (sets MONOMIND_ONNX_THREADS; default: up to 4, 0 leaves it to ONNX Runtime). Lower it to leave the machine free during a long run',
      type: 'string',
    },
  ],
  examples: [
    { command: 'monomind doc ingest ./docs', description: 'Ingest all docs in a directory' },
    {
      command: 'monomind doc ingest ~/notes --global',
      description: 'Ingest into the global brain (auto-detected for paths outside the project)',
    },
    { command: 'monomind doc ingest report.pdf', description: 'Ingest a single file' },
    {
      command: 'monomind doc ingest docs README.md',
      description: 'Ingest several paths in one run',
    },
  ],
  action: async (ctx: CommandContext): Promise<CommandResult> => {
    // Unknown flags are accepted, so a dry run asked for would write the index.
    if (ctx.flags.dryRun !== undefined && ctx.flags.dryRun !== false) {
      output.printError('doc ingest has no --dry-run: nothing was ingested.');
      return { success: false, exitCode: 1 };
    }

    // --embedder is kept only so existing scripts don't break. Chunks are stored
    // through the memory bridge, which always embeds with its own model; an
    // override here never reached it (it only swapped embedding-operations'
    // model), and a different-dimension model could not share the store.
    const embedder = ctx.flags.embedder as string | undefined;
    if (embedder && embedder !== 'minilm') {
      output.printWarning(
        `--embedder ${embedder} is ignored: documents are always embedded with the memory model (see MONOMIND_EMBEDDING_TIER).`,
      );
    }

    if (ctx.flags.threads !== undefined) {
      const threads = String(ctx.flags.threads).trim();
      if (!/^\d+$/.test(threads)) {
        output.printError(`--threads takes a whole number, got "${threads}"`);
        return { success: false, exitCode: 1 };
      }
      process.env.MONOMIND_ONNX_THREADS = threads;
    }

    // Several paths run one after another in this process — the session-start
    // reindex passes its whole scope (docs/, doc/, top-level *.md) at once
    // rather than racing parallel ingests on one store (#416).
    const targets = ctx.args.length > 0 ? ctx.args : ['.'];
    if (targets.length === 1) return settle(ctx, await ingestTarget(ctx, targets[0]));
    let success = true;
    const data: unknown[] = [];
    for (const target of targets) {
      const r = await ingestTarget(ctx, target);
      if (!r.success) success = false;
      data.push(r.data);
    }
    return settle(ctx, success ? { success, data } : { success, data, exitCode: 1 });
  },
};

/** After an automatic run, forget the stale records no target covered: a renamed
 *  top-level file, or a `docs/` that is now excluded. */
async function settle(ctx: CommandContext, result: CommandResult): Promise<CommandResult> {
  const { isAutomaticRun } = await import('../knowledge/document-exclusion.js');
  if (!isAutomaticRun()) return result;
  const { forgetStaleAutomatic } = await import('../knowledge/document-pipeline.js');
  await forgetStaleAutomatic(getProjectRoot(ctx.cwd || process.cwd()));
  return result;
}

const reportReembedded = (count: number): void =>
  output.writeln(output.dim(`  Added vectors to ${count} unchanged chunk(s)`));

async function ingestTarget(ctx: CommandContext, target: string): Promise<CommandResult> {
  const { ingestDocument, ingestDirectory } = await import('../knowledge/document-pipeline.js');
  const { isAutomaticRun, rememberNamed } = await import('../knowledge/document-exclusion.js');
  const { effectiveRoot } = await import('../knowledge/document-store.js');
  const { isWithin, resolvesWithin } = await import('../knowledge/real-path.js');
  const automatic = isAutomaticRun();
  const fs = await import('node:fs');
  const resolved = path.resolve(target);

  // Zero-decision routing: an explicit --global wins; otherwise paths OUTSIDE
  // this project belong to the personal brain (a project-scoped store would
  // never surface them again from another project).
  let scope = String(ctx.flags.scope || 'shared');
  if (ctx.flags.global === true) {
    scope = 'global';
  } else if (!ctx.flags.scope) {
    // Against the PROJECT ROOT, not the cwd: from a package subdirectory,
    // `doc ingest ../../docs` targets this very project, and routing it to
    // the personal brain because it sits above the cwd is simply wrong.
    const relToCwd = path.relative(getProjectRoot(ctx.cwd || process.cwd()), resolved);
    if (relToCwd.startsWith('..') || path.isAbsolute(relToCwd)) {
      scope = 'global';
      output.writeln(
        output.dim(
          `  ${target} is outside this project — ingesting into the global brain (use --scope shared to force project scope)`,
        ),
      );
    }
  }

  // A link inside the project that leads out of it is not taken by name
  // either: its real path is what would be indexed. A path outside the
  // project that is not reached through such a link goes to the global brain
  // as above.
  const project = getProjectRoot(ctx.cwd || process.cwd());
  if (
    fs.existsSync(resolved) &&
    isWithin(project, resolved) &&
    !resolvesWithin(resolved, project)
  ) {
    const why = `${target} is a link that leads outside this project`;
    if (automatic) {
      output.writeln(output.dim(`  Skipped ${why}`));
      return { success: true };
    }
    output.printError(`${why}; name the path it leads to instead`);
    return { success: false, exitCode: 1 };
  }

  const spinner = output.createSpinner({ text: 'Indexing documents...' });
  spinner.start();

  try {
    const stat = fs.statSync(resolved);
    if (!automatic) {
      const root = effectiveRoot(scope, getProjectRoot(ctx.cwd || process.cwd()));
      rememberNamed(root, scope, resolved);
    }

    if (stat.isDirectory()) {
      spinner.stop();
      const quiet = output.isQuiet() || ctx.flags.json === true || ctx.flags.format === 'json';
      const progress = quiet ? undefined : createIngestProgress();
      let result: Awaited<ReturnType<typeof ingestDirectory>>;
      try {
        result = await ingestDirectory(resolved, scope, {
          rootDir: getProjectRoot(ctx.cwd || process.cwd()),
          automatic,
          onFiles: progress?.onFiles,
          onProgress: progress?.onProgress,
          onChunk: progress?.onChunk,
        });
      } finally {
        progress?.done();
      }
      spinner.result(
        `Indexed ${result.totalChunks} chunks from ${result.filesProcessed} files (${result.filesSkipped} skipped)`,
      );
      if (result.reembeddedChunks) reportReembedded(result.reembeddedChunks);
      if (result.unembeddedChunks) output.printWarning(unembeddedWarning(result.unembeddedChunks));
      reportSweep(result);
      if (result.errors.length) return { success: false, exitCode: 1, data: result };
      return { success: true, data: result };
    } else {
      const result = await ingestDocument(resolved, scope, undefined, undefined, { automatic });
      if (result.skipped && !result.error) {
        spinner.result(
          `Already indexed: ${path.basename(resolved)} (${result.chunksIndexed} chunks)`,
        );
      } else if (result.excluded || result.retired) {
        spinner.result(`Skipped ${path.basename(resolved)}: ${result.error}`);
      } else if (result.error) {
        spinner.fail(result.error);
        return { success: false };
      } else {
        spinner.result(`Indexed ${result.chunksIndexed} chunks from ${path.basename(resolved)}`);
      }
      if (result.reembeddedChunks) reportReembedded(result.reembeddedChunks);
      if (result.unembeddedChunks) output.printWarning(unembeddedWarning(result.unembeddedChunks));
      return { success: true, data: result };
    }
  } catch (err) {
    spinner.fail(String(err));
    return { success: false, exitCode: 1 };
  }
}
