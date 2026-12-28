import type { MCPTool } from '../types.js';
import { getProjectCwd } from '../types.js';
import { sourceRootOf } from './index-location.js';
import { semanticModelAvailable } from './semantic.js';
import {
  _isValidDb,
  computeCommitsBehind,
  getDbPath,
  getIndexRoot,
  noIndexResult,
  text,
  triggerBackgroundBuild,
} from './shared.js';

// ── monograph_stats ─────────────────────────────────────────────────────────

export const monographStatsTool: MCPTool = {
  name: 'monograph_stats',
  description: 'Show node/edge/community counts and index freshness.',
  inputSchema: { type: 'object', properties: {} },
  handler: async () => {
    const dbPath = getDbPath();
    if (!_isValidDb(dbPath)) return noIndexResult();
    const {
      openDb,
      closeDb,
      countNodes,
      countEdges,
      readManifest,
      embeddingStatus,
      isEmbeddingComplete,
    } = await import('@monoes/monograph');
    const db = openDb(dbPath, { fileMustExist: true });
    try {
      const nodes = countNodes(db);
      const edges = countEdges(db);
      const meta = db.prepare('SELECT key, value FROM index_meta').all() as {
        key: string;
        value: string;
      }[];
      // `manifest` is rendered below; the others are records the build keeps for itself.
      const internal = new Set([
        'manifest',
        'build_worktree',
        'build_inputs',
        'merkle_root_hash',
        'global_phases_pending',
        'embedding_complete',
      ]);
      const metaStr = meta
        .filter((m) => !internal.has(m.key))
        .map((m) => `  ${m.key}: ${m.value.length > 200 ? `${m.value.slice(0, 200)}…` : m.value}`)
        .join('\n');
      const manifest = readManifest(db);
      const top = (counts: Record<string, number>, n: number) =>
        Object.entries(counts)
          .sort((a, b) => b[1] - a[1])
          .slice(0, n)
          .map(([k, v]) => `${k} ${v}`)
          .join(', ');
      const manifestStr = manifest
        ? [
            '',
            `Last build: generation ${manifest.generation}, ${manifest.builtAt}, ${(manifest.durationMs / 1000).toFixed(1)}s, scope ${manifest.scope}, tool assets ${manifest.toolAssets ? 'on' : 'off'}, identity v${manifest.identityVersion}`,
            `  nodes by label: ${top(manifest.nodes, 8)}`,
            `  edges by relation: ${top(manifest.edges, 8)}`,
            `  summarized symbols/files: ${manifest.summarized}`,
            `  parse warnings: ${manifest.parseWarnings.count}${manifest.parseWarnings.sample.length ? ` (e.g. ${manifest.parseWarnings.sample.slice(0, 3).join('; ')})` : ''}`,
          ].join('\n')
        : '\nLast build: no manifest recorded (index predates it — rebuild to get one).';
      const sem = embeddingStatus(db);
      const semPct = sem.total > 0 ? Math.floor((sem.embedded * 100) / sem.total) : 0;
      const semGated =
        sem.total > 0 && !isEmbeddingComplete(db) && sem.embedded * 10 < sem.total * 9;
      const semanticStr =
        sem.total === 0
          ? ''
          : sem.embedded === 0
            ? (await semanticModelAvailable())
              ? `\nSemantic search: 0/${sem.total} (0%) embedded — keyword only for now until 90% is reached; runs in the background after a build, or: monomind monograph embed`
              : '\nSemantic search: off — embedding model not installed (keyword only). Run: monomind download-embeddings'
            : sem.embedded >= sem.total
              ? `\nSemantic search: ${sem.embedded}/${sem.total} summaries embedded (${sem.model})`
              : semGated
                ? `\nSemantic search: ${sem.embedded}/${sem.total} (${semPct}%) summaries embedded (${sem.model}) — keyword only for now until 90% is reached`
                : `\nSemantic search: ${sem.embedded}/${sem.total} (${semPct}%) summaries embedded (${sem.model}) — catching up in the background`;
      return text(
        `Monograph index stats:\n  nodes: ${nodes}\n  edges: ${edges}\n${metaStr}${manifestStr}${semanticStr}`,
      );
    } finally {
      closeDb(db);
    }
  },
};

// ── monograph_health ────────────────────────────────────────────────────────

const LISTED_PATHS = 10;

/** What the working tree holds that the graph does not, or that it all is indexed. */
function workingTreeLine(report: import('@monoes/monograph').StalenessReport): string {
  const { unreflectedFileCount: changed, dirtyFileCount: dirty } = report;
  if (changed === null) return 'Working tree: could not be checked for uncommitted edits';
  if (changed > 0) {
    const sample = report.unreflectedPaths.slice(0, LISTED_PATHS).join(', ');
    const more = changed > LISTED_PATHS ? ', …' : '';
    return `Working tree: ${changed} path(s) changed since the build, not reflected in the graph — ${sample}${more}`;
  }
  return dirty
    ? `Working tree: ${dirty} uncommitted path(s), indexed with their current content`
    : 'Working tree: clean';
}

/**
 * Anything other than `fresh` means the graph can be missing symbols the caller
 * is asking about. Say so, and say what to do instead — graph-first guidance is
 * only sound while coverage is adequate.
 */
function coverageNote(state: string): string[] {
  if (state === 'fresh') return [];
  if (state === 'building')
    return ['A rebuild is in progress — results reflect the previous build until it finishes.'];
  return [
    'Coverage warning: the graph may be incomplete or out of date, so a missing result is not',
    'evidence of absence. Ordinary code search (grep/rg over the working tree) is a legitimate',
    'fallback here — use it rather than trusting an empty or partial graph answer.',
  ];
}

export const monographHealthTool: MCPTool = {
  name: 'monograph_health',
  description:
    'Report index freshness as an explicit state (fresh / stale / building / partial / unknown) with the indexed revision, source scope, dirty-worktree status, parser warnings and last refresh error.',
  inputSchema: { type: 'object', properties: {} },
  handler: async () => {
    const { openDb, closeDb, checkStalenessAsync, embeddingStatus, isEmbeddingComplete } =
      await import('@monoes/monograph');
    const repoPath = getProjectCwd();
    const db = openDb(getDbPath(), { fileMustExist: true });
    try {
      const nodeCount = (db.prepare('SELECT COUNT(*) AS c FROM nodes').get() as { c: number }).c;
      if (nodeCount === 0) {
        return text('Index has never been built. Run monograph_build first.');
      }

      const report = await checkStalenessAsync(db, sourceRootOf(repoPath));
      const lines = [
        `Index status: ${report.state.toUpperCase()}`,
        `Reason: ${report.reason}`,
        `Nodes: ${nodeCount}`,
        `Indexed revision: ${report.indexedRevision ?? 'not recorded'}${
          report.indexedAt ? ` (built ${report.indexedAt})` : ''
        }`,
        `Current HEAD: ${report.currentCommit ?? 'unavailable'}`,
        `Source scope: ${report.sourceScope ?? 'not recorded'}`,
      ];

      lines.push(workingTreeLine(report));

      if (report.changedSince.length > 0) {
        lines.push(`Files changed since the indexed revision: ${report.changedSince.length}`);
      }
      if (report.parserWarnings) {
        lines.push(
          `Parser warnings from the last build: ${report.parserWarningCount} (e.g. ${report.parserWarnings[0]})`,
          'Symbols in those files may be missing from the graph; read them directly.',
        );
      }
      if (report.missingSourceCount) {
        const sample = report.missingSources.slice(0, LISTED_PATHS).join('; ');
        lines.push(`Source files not indexed: ${report.missingSourceCount} — ${sample}`);
      }
      if (report.lastRefreshError) {
        lines.push(`Last refresh error: ${report.lastRefreshError}`);
      }
      const sem = embeddingStatus(db);
      if (
        sem.total > 0 &&
        !isEmbeddingComplete(db) &&
        sem.embedded * 10 < sem.total * 9 &&
        (sem.embedded > 0 || (await semanticModelAvailable()))
      ) {
        const pct = Math.floor((sem.embedded * 100) / sem.total);
        lines.push(
          `Semantic search: ${sem.embedded}/${sem.total} (${pct}%) embedded — keyword only for now (below 90%)`,
        );
      }
      if (!report.indexedRevision) {
        lines.push('Run monograph_build to record a revision and enable staleness tracking.');
      }

      const note = coverageNote(report.state);
      if (note.length > 0) lines.push('', ...note);

      return text(lines.join('\n'));
    } finally {
      closeDb(db);
    }
  },
};

// ── monograph_staleness ─────────────────────────────────────────────────────

export const monographStalenessTool: MCPTool = {
  name: 'monograph_staleness',
  description:
    'Index freshness detection. Returns { commitsBehind, status, triggered } plus the evidence behind the verdict: indexed revision, source scope, dirty-worktree status, parser warnings, last refresh error, and whether graph answers may be incomplete. `status` is one of fresh | stale | building | partial | unknown — "unknown" means freshness could not be determined, not that the index is up to date. Triggers a background rebuild when the indexed commit is not HEAD.',
  inputSchema: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Absolute path to the repo (defaults to project cwd)' },
    },
  },
  handler: async (input) => {
    const repoPath = (input.path as string | undefined) ?? getProjectCwd();
    const result = await computeCommitsBehind(repoPath);

    const commitsBehind = result?.commitsBehind ?? 0;

    // Evidence behind the verdict — a commit count alone cannot see uncommitted
    // edits, a missing revision record, or a build that failed halfway.
    let report: import('@monoes/monograph').StalenessReport | null = null;
    const dbPath = getDbPath(input.path as string | undefined);
    if (_isValidDb(dbPath)) {
      const { openDb, closeDb, checkStalenessAsync } = await import('@monoes/monograph');
      const db = openDb(dbPath, { fileMustExist: true });
      try {
        report = await checkStalenessAsync(db, sourceRootOf(repoPath));
      } finally {
        closeDb(db);
      }
    }

    // After reading the report, so it describes the index as it was found.
    const triggered =
      result && !result.matchesHead && report?.currentCommit
        ? triggerBackgroundBuild(repoPath, report.currentCommit)
        : false;

    if (!report) {
      return text(
        JSON.stringify({
          commitsBehind,
          status: 'unknown',
          triggered,
          reason: 'No usable monograph index was found, so freshness cannot be determined.',
          mayBeIncomplete: true,
          grepFallbackAppropriate: true,
        }),
      );
    }

    const status = triggered ? 'building' : report.state;
    return text(
      JSON.stringify({
        commitsBehind,
        status,
        triggered,
        reason: report.reason,
        indexedRevision: report.indexedRevision,
        indexedAt: report.indexedAt,
        sourceScope: report.sourceScope,
        dirtyWorktree: report.dirtyWorktree,
        dirtyFileCount: report.dirtyFileCount,
        dirtyPaths: report.dirtyPaths,
        unreflectedFileCount: report.unreflectedFileCount,
        unreflectedPaths: report.unreflectedPaths,
        parserWarnings: report.parserWarnings,
        parserWarningCount: report.parserWarningCount,
        ...(report.missingSourceCount
          ? {
              missingSourceCount: report.missingSourceCount,
              missingSources: report.missingSources,
            }
          : {}),
        lastRefreshError: report.lastRefreshError,
        mayBeIncomplete: report.mayBeIncomplete,
        // Graph-first guidance only holds while coverage does; say when it doesn't.
        grepFallbackAppropriate: status !== 'fresh' && status !== 'building',
      }),
    );
  },
};

// ── monograph_doctor ────────────────────────────────────────────────────────

export const monographDoctorTool: MCPTool = {
  name: 'monograph_doctor',
  description:
    'Run platform diagnostics — checks Node version, SQLite DB health, node count, disk space.',
  inputSchema: {
    type: 'object',
    properties: {},
  },
  handler: async (_input) => {
    const { runDoctor } = await import('@monoes/monograph');
    const result = await runDoctor(getIndexRoot());
    const lines = result.checks.map(
      (c) =>
        `${c.status === 'ok' ? '✅' : c.status === 'warn' ? '⚠️' : '❌'} ${c.name}: ${c.message}`,
    );
    if (!result.healthy) lines.push('\nSome checks failed. Run monograph build to fix.');
    return text(lines.join('\n'));
  },
};
