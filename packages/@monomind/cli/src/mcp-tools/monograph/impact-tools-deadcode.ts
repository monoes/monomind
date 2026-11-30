import type { DeadCodeReport, DeadSymbol, OrphanFile, SymbolRef } from '@monoes/monograph';
import type { MCPTool } from '../types.js';
import { getProjectCwd } from '../types.js';
import { sourceRootOf } from './index-location.js';
import {
  CHANGED_NOTE,
  clip,
  fitted,
  MAX_ANSWER_CHARS,
  matchesPath,
  type PageArgs,
  pageArgs,
  pageProperties,
  rowsFor,
} from './listing.js';
import { _isValidDb, getDbPath, text } from './shared.js';
import { findStaleDist, type StaleDist } from './stale-dist.js';

// ── monograph_dead_code ──────────────────────────────────────────────────────

const ROWS = 30;
/** The default answer, with its notices, stays under 8,000 characters (#882). */
const DEFAULT_CHARS = 7_000;
const SOURCE_CHARS = 60;
const DETAILED_SOURCE_CHARS = 200;
const MAX_LISTED_REFERENCES = 5;
const MAX_LISTED_STALE = 10;

/** One page of a list, and what is left after it. */
function pageOf<T>(items: T[], page: PageArgs, scale: number) {
  const shown = items.slice(page.offset, page.offset + rowsFor(page, ROWS, scale));
  const next = page.offset + shown.length;
  return {
    shown,
    ...(page.offset ? { offset: page.offset } : {}),
    ...(next < items.length
      ? {
          more: `${items.length - next} more: offset=${next}, or narrow with categories or pathFilter`,
        }
      : {}),
  };
}

/** Says a count of 0 comes from `pathFilter`, not from there being nothing. */
const noneMatching = (page: PageArgs, total: number, left: number) =>
  total > 0 && left === 0
    ? { filtered: `pathFilter "${page.pathFilter}" matches none of ${total}` }
    : {};

const doubted = (item: { doubt?: string }) =>
  item.doubt ? { confidence: `low: ${item.doubt}` } : {};

const referencedBy = (item: { referencedBy: string[] }, page: PageArgs) =>
  page.detailed && item.referencedBy.length > 0
    ? { referencedBy: item.referencedBy.slice(0, MAX_LISTED_REFERENCES) }
    : {};

function deadFunctions(
  report: DeadCodeReport,
  ref: (node: DeadSymbol) => SymbolRef,
  page: PageArgs,
  scale: number,
) {
  const matching = report.symbols.filter((s) => matchesPath(page, s.filePath));
  const { shown, ...rest } = pageOf(matching, page, scale);
  const max = page.detailed ? DETAILED_SOURCE_CHARS : SOURCE_CHARS;
  return {
    count: matching.length,
    ...noneMatching(page, report.symbols.length, matching.length),
    ...rest,
    candidates: shown.map((symbol) => {
      const { id, lines, source, changed } = ref(symbol);
      return {
        id,
        lines,
        source: changed ? CHANGED_NOTE : clip(source, max),
        ...doubted(symbol),
        ...(page.detailed ? { nodeId: symbol.id } : {}),
        ...referencedBy(symbol, page),
      };
    }),
    ...(report.staleSymbols > 0
      ? {
          staleIndexEntries: report.staleSymbols,
          note: 'Some graph entries reference deleted functions. Rebuild the index with monograph_build to clean up.',
        }
      : {}),
  };
}

function orphanFiles(report: DeadCodeReport, page: PageArgs, scale: number) {
  const list = (files: OrphanFile[]) => {
    const matching = files.filter((f) => matchesPath(page, f.filePath));
    const none = noneMatching(page, files.length, matching.length);
    return { count: matching.length, ...none, ...pageOf(matching, page, scale) };
  };
  const row = (f: OrphanFile) => ({ file: f.filePath, ...doubted(f), ...referencedBy(f, page) });
  const { shown, ...importing } = list(report.orphanFiles);
  const { shown: alone, ...isolated } = list(report.isolatedFiles);
  return {
    ...importing,
    note: 'Code files that import something while nothing imports, calls or re-exports them. Verify before deleting.',
    candidates: shown.map((f) => ({ ...row(f), outboundImports: f.outboundImports })),
    ...(isolated.count > 0
      ? {
          isolated: {
            ...isolated,
            note: 'No edges in either direction: likely standalone scripts or entry points.',
            files: alone.map(row),
          },
        }
      : {}),
  };
}

function staleDist(stale: StaleDist, page: PageArgs, scale: number) {
  if (!stale.findings) return stale;
  const matching = stale.findings.filter((f) => matchesPath(page, f.package));
  const { shown, ...rest } = pageOf(matching, page, scale);
  Object.assign(rest, noneMatching(page, stale.findings.length, matching.length));
  const capped = (names: string[]) =>
    names.length > MAX_LISTED_STALE
      ? [...names.slice(0, MAX_LISTED_STALE), `… ${names.length - MAX_LISTED_STALE} more`]
      : names;
  return {
    ...stale,
    ...rest,
    findings: shown.map((f) => ({
      ...f,
      staleDirs: capped(f.staleDirs),
      staleFiles: capped(f.staleFiles),
    })),
  };
}

export const monographDeadCodeTool: MCPTool = {
  name: 'monograph_dead_code',
  description:
    'Dead code candidates (paged JSON): unreferenced exported functions, unimported files, stale dist. Verify before deleting.',
  inputSchema: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Repo path (default: cwd)' },
      categories: {
        type: 'array',
        items: { type: 'string', enum: ['dead-functions', 'orphan-files', 'stale-dist'] },
        description: 'Default: all',
      },
      ...pageProperties,
    },
  },
  handler: async (input) => {
    const { openDb } = await import('@monoes/monograph');
    const repoPath = (input.path as string | undefined) ?? getProjectCwd();
    const cats = (input.categories as string[] | undefined) ?? [
      'dead-functions',
      'orphan-files',
      'stale-dist',
    ];

    const dbPath = getDbPath(repoPath);
    const noIndex = () => ({
      ...text(JSON.stringify({ error: 'No monograph index found. Run monograph_build first.' })),
      isError: true,
    });
    if (!_isValidDb(dbPath)) return noIndex();
    let db: ReturnType<typeof openDb> | null = null;
    try {
      db = openDb(dbPath, { fileMustExist: true });
      // _isValidDb's size check can't distinguish a real index from an
      // empty-but-schema-migrated DB: verify actual content, so this reports
      // "never built" instead of a misleading "0 dead functions found".
      const { count } = db.prepare('SELECT COUNT(*) as count FROM nodes').get() as {
        count: number;
      };
      if (count === 0) return noIndex();
    } catch {
      return noIndex();
    }

    try {
      const { analyzeDeadCode, symbolRefs } = await import('@monoes/monograph');
      const wantsGraph = cats.includes('dead-functions') || cats.includes('orphan-files');
      const report = wantsGraph ? analyzeDeadCode(db, repoPath) : undefined;
      const stale = cats.includes('stale-dist') ? findStaleDist(repoPath) : undefined;
      const ref = symbolRefs(db, sourceRootOf(repoPath));
      const page = pageArgs(input);
      const maxChars = page.limit || page.detailed ? MAX_ANSWER_CHARS : DEFAULT_CHARS;

      const render = (scale: number): string =>
        JSON.stringify({
          ...(report && cats.includes('dead-functions')
            ? { 'dead-functions': deadFunctions(report, ref, page, scale) }
            : {}),
          ...(report && cats.includes('orphan-files')
            ? { 'orphan-files': orphanFiles(report, page, scale) }
            : {}),
          ...(stale ? { 'stale-dist': staleDist(stale, page, scale) } : {}),
        });

      return text(fitted(render, maxChars));
    } finally {
      db?.close();
    }
  },
};
