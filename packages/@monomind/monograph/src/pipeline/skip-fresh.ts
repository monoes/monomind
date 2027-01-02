/**
 * Skip-when-fresh (#881): whether a build would reproduce the stored graph, so
 * that it can return without writing.
 */
import { createHash } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { extractorFingerprint } from '../cache/extractor-fingerprint.js';
import { checkStaleness } from '../staleness/git-staleness.js';
import { closeDb, openDb } from '../storage/db.js';
import { coverageFingerprint } from '../test-impact/coverage-ingest.js';
import { hasPendingGlobalPhases } from './global-phases.js';
import {
  readCompilerResolution,
  readIndexScope,
  readToolAssets,
  scopeForOptions,
} from './index-scope.js';
import { readManifest } from './manifest.js';
import { readDefinitions } from './phases/agent-registry.js';
import { listHiddenFiles } from './phases/scan.js';
import type { PipelineOptions } from './types.js';

/**
 * `index_meta` key set before a build starts and removed once it has finished,
 * its report included: left behind by a build that was killed or failed.
 */
export const BUILD_MARKER_KEY = 'build_in_progress';
/** `index_meta` key of the {@link BuildInputs} of the last build. */
const INPUTS_KEY = 'build_inputs';

/** What a graph depends on that neither git nor the other index_meta rows show. */
export interface BuildInputs {
  maxFileSizeBytes: number;
  ignore: string[];
  llmMaxSections: number;
  report: string;
  /** Stamp of the indexed files git does not list; empty when there are none. */
  hidden: string;
  /** Whether the optional TypeScript compiler pass completed for this build (#891). */
  compilerResolution?: boolean;
}

/** The settings a caller stated, as opposed to the resolved ones. */
export interface FreshnessRequest {
  codeOnly?: boolean;
  includeToolAssets?: boolean;
  compilerResolution?: boolean;
  /** Resolved path of an explicitly requested report. */
  reportPath?: string;
}

function stamp(file: string): string {
  try {
    const { size, mtimeMs } = statSync(file);
    return `${size}:${mtimeMs}`;
  } catch {
    return 'gone';
  }
}

/** Size and modification time of the files whose changes `git status` cannot show. */
function hiddenStamp(root: string, ignore: string[], includeToolAssets: boolean): string {
  const files = listHiddenFiles(root, ignore, includeToolAssets);
  if (includeToolAssets) {
    files.push(...readDefinitions(root).map((d) => resolve(root, d.filePath)));
  }
  if (files.length === 0) return '';
  const hash = createHash('sha1');
  for (const file of files.sort()) hash.update(`${file}\0${stamp(file)}\n`);
  return hash.digest('hex');
}

/** Read before the build reads any file, so that an edit made during it shows. */
export function captureBuildInputs(
  root: string,
  options: PipelineOptions,
  reportPath: string,
): BuildInputs {
  const {
    maxFileSizeBytes,
    ignore,
    llmMaxSections,
    includeToolAssets = false,
    compilerResolution = false,
  } = options;
  const hidden = hiddenStamp(root, ignore, includeToolAssets);
  return {
    maxFileSizeBytes,
    ignore,
    llmMaxSections,
    report: reportPath,
    hidden,
    compilerResolution,
  };
}

export function writeBuildInputs(db: ReturnType<typeof openDb>, inputs: BuildInputs): void {
  db.prepare('INSERT OR REPLACE INTO index_meta VALUES (?, ?)').run(
    INPUTS_KEY,
    JSON.stringify(inputs),
  );
}

function readMeta(db: ReturnType<typeof openDb>, key: string): string | undefined {
  const row = db.prepare('SELECT value FROM index_meta WHERE key = ?').get(key) as
    | { value: string }
    | undefined;
  return row?.value;
}

/** Whether the stored graph came from this extractor, with the settings this build asks for. */
function matchesRequest(
  db: ReturnType<typeof openDb>,
  root: string,
  options: PipelineOptions,
  asked: FreshnessRequest,
): boolean {
  if (readMeta(db, BUILD_MARKER_KEY) !== undefined) return false;
  if (hasPendingGlobalPhases(db)) return false;
  if (readManifest(db)?.extractor !== extractorFingerprint()) return false;
  // Coverage reports are usually ignored by git: new ones must still be read.
  const coverage = readMeta(db, 'test_coverage');
  const read = coverage ? (JSON.parse(coverage) as { fingerprint: string }).fingerprint : '';
  if (read !== coverageFingerprint(root)) return false;

  const { codeOnly, includeToolAssets, compilerResolution, reportPath } = asked;
  if (codeOnly !== undefined && scopeForOptions(codeOnly) !== readIndexScope(db)) return false;
  const toolAssets = readToolAssets(db) ?? false;
  if (includeToolAssets !== undefined && includeToolAssets !== toolAssets) return false;

  const raw = readMeta(db, INPUTS_KEY);
  if (!raw) return false;
  const built = JSON.parse(raw) as BuildInputs;
  const storedCompiler = readCompilerResolution(db) ?? Boolean(built.compilerResolution);
  if (compilerResolution !== undefined && compilerResolution !== storedCompiler) return false;
  const wantCompiler = compilerResolution ?? storedCompiler;
  if (wantCompiler !== Boolean(built.compilerResolution)) return false;
  if (reportPath && (reportPath !== built.report || !existsSync(reportPath))) return false;
  return (
    options.maxFileSizeBytes === built.maxFileSizeBytes &&
    JSON.stringify(options.ignore) === JSON.stringify(built.ignore) &&
    // Asking for no LLM keeps what an earlier pass inferred.
    options.llmMaxSections <= built.llmMaxSections &&
    hiddenStamp(root, options.ignore, toolAssets) === built.hidden
  );
}

/** The message of a skip when the index in `dbPath` is current, else null. */
export function freshIndexMessage(
  dbPath: string,
  root: string,
  options: PipelineOptions,
  asked: FreshnessRequest,
): string | null {
  if (!existsSync(dbPath)) return null;
  const db = openDb(dbPath);
  try {
    const report = checkStaleness(db, root, { holdsBuildLock: true });
    // Gate on the explicit state, not the legacy `isStale` boolean, which only
    // reflects commit divergence and is false when git is unavailable.
    // `partial` without a failed refresh means fresh but for missing source,
    // which a rebuild would only record again (#912).
    const incomplete = report.state === 'partial' && !report.lastRefreshError;
    if (report.state !== 'fresh' && !incomplete) return null;
    if (!matchesRequest(db, root, options, asked)) return null;
    return report.parserWarningCount
      ? `Index is up to date, with ${report.parserWarningCount} parser warning(s) — skipping rebuild`
      : 'Index is fresh — skipping rebuild';
  } finally {
    closeDb(db);
  }
}
