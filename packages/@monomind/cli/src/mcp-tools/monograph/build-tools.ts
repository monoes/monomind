import { join, resolve, sep } from 'node:path';
import type { MonographDetectChangesResult, TestCommands } from '@monoes/monograph';
import { explainMonographError } from '../../utils/native-binding.js';
import type { MCPTool } from '../types.js';
import { getProjectCwd } from '../types.js';
import { buildInChild } from './build-process.js';
import { type BuildProgress, buildSummary } from './build-summary.js';
import { sourceRootOf } from './index-location.js';
import { triggerBackgroundEmbed } from './semantic.js';
import { _isValidDb, getDbPath, getIndexRoot, noIndexResult, text } from './shared.js';
import { dependentLines, runLines, testLine } from './test-lines.js';

// ── Active watcher registry ──────────────────────────────────────────────────
const _activeWatchers = new Map<string, any>();

// ── monograph_build ───────────────────────────────────────────────────────────

export const monographBuildTool: MCPTool = {
  name: 'monograph_build',
  description:
    'Build (or rebuild) the Monograph knowledge graph for a path. Parses all code via tree-sitter and indexes into SQLite.',
  inputSchema: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Absolute path to the repo (defaults to project cwd)' },
      codeOnly: {
        type: 'boolean',
        description: 'true drops docs from the index; omit to keep scope',
      },
      force: { type: 'boolean', description: 'Force full rebuild even if index is fresh' },
      toolAssets: {
        type: 'boolean',
        description: 'Index .pi/.claude assets (opt-in)',
      },
      incremental: {
        type: 'boolean',
        description:
          'Skip rebuild if the index is current: at HEAD, no edits since (default false)',
      },
    },
  },
  handler: async (input) => {
    const repoPath = (input.path as string | undefined) ?? getProjectCwd();
    const progress: BuildProgress[] = [];
    let outcome: Awaited<ReturnType<typeof buildInChild>> | undefined;
    try {
      outcome = await buildInChild(
        repoPath,
        {
          codeOnly: input.codeOnly as boolean | undefined,
          force: (input.force as boolean | undefined) ?? false,
          includeToolAssets: input.toolAssets as boolean | undefined,
          incremental: (input.incremental as boolean | undefined) ?? false,
        },
        (p) => progress.push(p),
      );
    } catch (err) {
      return {
        ...text(`Monograph build failed for ${repoPath}:\n${explainMonographError(err)}`),
        isError: true,
      };
    }
    if (outcome?.status === 'skipped' && outcome.reason === 'locked') {
      return {
        ...text(`Monograph index for ${repoPath} was not built. ${outcome.message}.`),
        isError: true,
      };
    }
    const skipped = outcome?.status === 'skipped';
    if (!skipped) triggerBackgroundEmbed(join(resolve(repoPath), '.monomind', 'monograph.db'));
    const headline = skipped
      ? `Index was already fresh — no rebuild needed for ${repoPath}`
      : `Monograph build complete for ${repoPath}`;
    const { missingSourceWarnings } = await import('@monoes/monograph');
    return text(buildSummary(headline, outcome, progress, missingSourceWarnings));
  },
};

// ── monograph_watch ───────────────────────────────────────────────────────────

export const monographWatchTool: MCPTool = {
  name: 'monograph_watch',
  description: 'Start incremental file watcher. Rebuilds index on file changes (3s debounce).',
  inputSchema: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Repo path (defaults to project cwd)' },
    },
  },
  handler: async (input) => {
    const { MonographWatcher, createRebuildQueue } = await import('@monoes/monograph');
    const repoPath = (input.path as string | undefined) ?? getProjectCwd();
    if (_activeWatchers.has(repoPath)) {
      return text(`Monograph watcher already running for ${repoPath}.`);
    }
    const watcher = new MonographWatcher(repoPath);
    // Serialized and retried on a held build lock, so a change batch is never
    // dropped (#338).
    const queue = createRebuildQueue({
      build: () => buildInChild(repoPath),
      onEvent: (e) => {
        if (e.kind === 'failed' && (process.env.DEBUG || process.env.MONOMIND_DEBUG))
          console.error('[monograph_watch] background rebuild failed:', e.error);
      },
    });
    watcher.on('monograph:updated', (paths: string[]) => queue.enqueue(paths));
    await watcher.start();
    _activeWatchers.set(repoPath, {
      stop: async () => {
        queue.stop();
        await watcher.stop();
      },
    });
    return text(`Monograph watcher started for ${repoPath}. Watching for file changes...`);
  },
};

// ── monograph_watch_stop ──────────────────────────────────────────────────────

export const monographWatchStopTool: MCPTool = {
  name: 'monograph_watch_stop',
  description: 'Stop the Monograph file watcher.',
  inputSchema: {
    type: 'object',
    properties: {
      path: {
        type: 'string',
        description: 'Repo path whose watcher to stop (defaults to project cwd)',
      },
    },
  },
  handler: async (input) => {
    const repoPath = (input.path as string | undefined) ?? getProjectCwd();
    const watcher = _activeWatchers.get(repoPath);
    if (!watcher) {
      return text(`No active watcher found for ${repoPath}.`);
    }
    await watcher.stop();
    _activeWatchers.delete(repoPath);
    return text(`Monograph watcher stopped for ${repoPath}.`);
  },
};

// ── monograph_detect_changes ──────────────────────────────────────────────────

const MAX_CHANGE_TESTS = 20;

/** Render a change report for direct LLM navigation instead of raw JSON. */
function renderChanges(
  r: MonographDetectChangesResult,
  run: (files: string[]) => TestCommands,
): string {
  if (r.changedFiles.length === 0) return `No changes. Compared: ${r.comparison}.`;
  const lines: string[] = [`Compared: ${r.comparison}.`];
  const section = <T>(title: string, items: T[], max: number, line: (item: T) => string) => {
    if (items.length === 0) return;
    lines.push('', `${title} (${items.length}):`);
    for (const item of items.slice(0, max)) lines.push(`  ${line(item)}`);
    if (items.length > max) lines.push(`  … ${items.length - max} more`);
  };
  const at = (n: { filePath: string | null; startLine: number | null }) =>
    n.filePath ? (n.startLine != null ? `${n.filePath}:${n.startLine}` : n.filePath) : '';
  const untracked = new Set(r.untrackedFiles);
  section('Changed files', r.changedFiles, 30, (f) => (untracked.has(f) ? `${f}  (untracked)` : f));
  if (r.omittedFiles > 0) lines.push(`  ${r.omittedFiles} further file(s) were not analysed.`);
  section('Affected symbols', r.affectedSymbols, 40, (s) => {
    const state = s.removed ? '  (removed)' : s.indexed ? '' : '  (not in the index)';
    return `[${s.label}] ${s.name}  ${at(s)}${state}`;
  });
  section('Direct callers', r.affectedCallers, 20, (n) => `[${n.label}] ${n.name}  ${at(n)}`);
  section('Tests to run', r.rankedTests, MAX_CHANGE_TESTS, (t) => testLine(t).trimStart());
  const listed = r.rankedTests.slice(0, MAX_CHANGE_TESTS).map((t) => t.filePath);
  lines.push(...runLines(run(listed)));
  if (r.rankedTests.length === 0) lines.push('', 'Tests to run: none found by static analysis.');
  lines.push(...dependentLines(r.uneditedDependents));
  section('Affected processes', r.affectedProcesses, 10, (p) => p.name);
  return lines.join('\n');
}

export const monographDetectChangesTool: MCPTool = {
  name: 'monograph_detect_changes',
  description:
    'Changes since the merge-base with the base branch (committed, staged, unstaged, untracked) → the symbols the changed lines fall in, their callers and the tests to run.',
  inputSchema: {
    type: 'object',
    properties: {
      baseBranch: { type: 'string', description: 'Base branch to compare with (default: main)' },
      includeTests: { type: 'boolean', description: 'Include changed test files (default: true)' },
    },
  },
  handler: async (input) => {
    const { openDb, closeDb, detectMonographChanges, testCommands } = await import(
      '@monoes/monograph'
    );
    const db = openDb(getDbPath(), { fileMustExist: true });
    try {
      const source = sourceRootOf(getProjectCwd());
      const result = await detectMonographChanges(
        db,
        {
          baseBranch: input.baseBranch as string | undefined,
          includeTests: input.includeTests as boolean | undefined,
        },
        source,
      );
      if (result.error) {
        return { ...text(`monograph_detect_changes failed: ${result.error}`), isError: true };
      }
      return text(renderChanges(result, (files) => testCommands(source, files)));
    } finally {
      closeDb(db);
    }
  },
};

// ── monograph_inject_context ──────────────────────────────────────────────────

export const monographInjectContextTool: MCPTool = {
  name: 'monograph_inject_context',
  description:
    'Inject monograph capabilities description into AGENTS.md or CLAUDE.md for AI agent discovery.',
  inputSchema: {
    type: 'object',
    properties: {
      targets: {
        type: 'array',
        items: { type: 'string', enum: ['claude', 'agents-md'] },
        description: 'Which files to update (default: both)',
      },
    },
  },
  handler: async (input) => {
    const { injectAiContext } = await import('@monoes/monograph');
    const repoPath = getProjectCwd();
    const result = await injectAiContext({
      repoPath,
      targets: input.targets as Array<'claude' | 'agents-md'> | undefined,
    });
    return text(`Injected context into: ${result.updated.join(', ') || 'none'}`);
  },
};

// ── monograph_skill_gen ───────────────────────────────────────────────────────

export const monographSkillGenTool: MCPTool = {
  name: 'monograph_skill_gen',
  description: 'Generate per-community skill files summarizing code structure for AI navigation.',
  inputSchema: {
    type: 'object',
    properties: {
      outputDir: {
        type: 'string',
        description: 'Output directory for skill files (default: .monomind/skills/)',
      },
    },
  },
  handler: async (input) => {
    const { generateSkillFiles } = await import('@monoes/monograph');
    const repoPath = getProjectCwd();
    const allowedRoot = resolve(repoPath);
    if (input.outputDir) {
      const outDir = resolve(input.outputDir as string);
      if (outDir !== allowedRoot && !outDir.startsWith(allowedRoot + sep)) {
        return text(`Error: outputDir must be within the project directory (${allowedRoot})`);
      }
    }
    // The graph may be the main checkout's; the files always go into this one.
    const result = await generateSkillFiles(
      getIndexRoot(),
      input.outputDir ? resolve(input.outputDir as string) : join(repoPath, '.monomind', 'skills'),
    );
    const dir =
      result.filesWritten.length > 0
        ? result.filesWritten[0].replace(/\/[^/]+$/, '/')
        : `${join(repoPath, '.monomind', 'skills')}/`;
    return text(`Generated ${result.communityCount} skill files in ${dir}`);
  },
};

// ── monograph_install_skills ──────────────────────────────────────────────────

export const monographInstallSkillsTool: MCPTool = {
  name: 'monograph_install_skills',
  description:
    'Install monograph skill files for a specific IDE/platform (claude, cursor, vscode, zed).',
  inputSchema: {
    type: 'object',
    properties: {
      platform: {
        type: 'string',
        description: 'Target platform: claude, cursor, vscode, or zed',
      },
      repoPath: {
        type: 'string',
        description: 'Absolute path to the repository (defaults to cwd)',
      },
    },
    required: ['platform'],
  },
  handler: async (input) => {
    const { openDb, closeDb } = await import('@monoes/monograph');
    const { installSkillsForPlatform } = await import('@monoes/monograph');
    const rawRepoPath = (input.repoPath as string | undefined) ?? getProjectCwd();
    const repoPath = resolve(rawRepoPath);
    const allowedRoot = resolve(getProjectCwd());
    if (repoPath !== allowedRoot && !repoPath.startsWith(allowedRoot + sep)) {
      return text(`Error: repoPath must be within the project directory (${allowedRoot})`);
    }
    const platform = input.platform as string;

    const validPlatforms = ['claude', 'cursor', 'vscode', 'zed'];
    if (!validPlatforms.includes(platform)) {
      return text(`Invalid platform "${platform}". Must be one of: ${validPlatforms.join(', ')}`);
    }

    // Load community data from graph
    const dbPath = getDbPath(repoPath);
    if (!_isValidDb(dbPath)) return noIndexResult(repoPath);
    let db: ReturnType<typeof openDb>;
    try {
      db = openDb(dbPath, { fileMustExist: true });
    } catch {
      return noIndexResult(repoPath);
    }

    let communities: Array<{ name: string; symbols: string[] }>;
    try {
      // Query distinct community IDs with exported symbols
      const communityIds = db
        .prepare(`
        SELECT DISTINCT community_id
        FROM nodes
        WHERE community_id IS NOT NULL
          AND label NOT IN ('File', 'Folder', 'Community', 'Concept')
        ORDER BY community_id
      `)
        .all() as Array<{ community_id: number }>;

      if (communityIds.length === 0) {
        closeDb(db);
        return text('No communities found in graph. Run monograph_build first.');
      }

      communities = communityIds.map(({ community_id }) => {
        // Derive a readable name from folder paths
        const pathRows = db
          .prepare(`
          SELECT file_path FROM nodes
          WHERE community_id = ? AND file_path IS NOT NULL
            AND label NOT IN ('File', 'Folder', 'Community', 'Concept')
          LIMIT 20
        `)
          .all(community_id) as Array<{ file_path: string }>;

        let name = `community-${community_id}`;
        const folderCounts = new Map<string, number>();
        for (const row of pathRows) {
          const parts = row.file_path.replace(/\\/g, '/').split('/').filter(Boolean);
          if (parts.length >= 2) {
            const folder = parts[parts.length - 2].toLowerCase();
            if (
              !['src', 'lib', 'core', 'utils', 'common', 'shared', 'helpers', 'dist'].includes(
                folder,
              )
            ) {
              folderCounts.set(folder, (folderCounts.get(folder) ?? 0) + 1);
            }
          }
        }
        let bestCount = 0;
        for (const [folder, count] of folderCounts) {
          if (count > bestCount) {
            bestCount = count;
            name = folder;
          }
        }

        // Collect exported symbol names
        const symbolRows = db
          .prepare(`
          SELECT name FROM nodes
          WHERE community_id = ? AND is_exported = 1
            AND label NOT IN ('File', 'Folder', 'Community', 'Concept')
          ORDER BY name
          LIMIT 50
        `)
          .all(community_id) as Array<{ name: string }>;

        return { name, symbols: symbolRows.map((r) => r.name) };
      });
    } catch (err: unknown) {
      closeDb(db);
      const msg = err instanceof Error ? err.message : String(err);
      return text(`Failed to query graph: ${msg}`);
    }
    closeDb(db);

    const result = await installSkillsForPlatform(repoPath, communities, {
      platform: platform as 'claude' | 'cursor' | 'vscode' | 'zed',
    });
    return text(
      `Installed ${result.filesWritten.length} skill files for ${result.platform} in ${result.outputDir}`,
    );
  },
};
