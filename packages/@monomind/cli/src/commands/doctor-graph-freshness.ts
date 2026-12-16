/**
 * Doctor — the monograph graph's freshness: whether it was built, whether a
 * build is running or failed, and whether it still describes the project.
 * Split from doctor-monograph-checks.ts.
 */

import { monomindDir } from '../utils/setup-dir.mjs';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import type { StalenessReport } from '@monoes/monograph';
import {
  classifyNativeModuleError,
  extractNativeModulePackageName,
} from '../utils/native-error.js';
import { type HealthCheck, MAX_DOCTOR_BUILD_LOG_SCAN_BYTES } from './doctor-env-checks.js';

function formatAge(ms: number): string {
  // Filesystem mtime can round to whole seconds and land a hair ahead of
  // Date.now() for a file written moments ago — clamp so that never reads
  // as a negative, nonsensical age.
  const minutes = Math.floor(Math.max(0, ms) / 60000);
  return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h`;
}

/**
 * Best-effort "when was this package's own install last touched" probe,
 * used only to soften a build.log-based failure (see #244) — never to
 * harden one, so a wrong or missing answer here is always safe. Resolves
 * `pkgName` from `cwd` (works through pnpm's symlinked store too, since
 * `require.resolve` follows symlinks to the real file) and returns the
 * latest mtime among its package.json and any `build/`/`prebuilds/` binary
 * output, or null if the package can't be resolved at all — the caller
 * treats null as "no evidence either way," not as "confirmed still broken."
 */
function findNativeModuleLastModifiedMs(pkgName: string, cwd: string): number | null {
  try {
    const require = createRequire(join(cwd, 'noop.js'));
    const entry = require.resolve(pkgName, { paths: [cwd] });
    let pkgDir = dirname(entry);
    for (let i = 0; i < 12 && !existsSync(join(pkgDir, 'package.json')); i++) {
      const parent = dirname(pkgDir);
      if (parent === pkgDir) return null;
      pkgDir = parent;
    }
    let latestMs = statSync(join(pkgDir, 'package.json')).mtimeMs;
    for (const sub of ['build', 'prebuilds']) {
      const subDir = join(pkgDir, sub);
      if (!existsSync(subDir)) continue;
      const stack = [subDir];
      while (stack.length > 0) {
        const current = stack.pop() as string;
        for (const entryName of readdirSync(current)) {
          const full = join(current, entryName);
          const st = statSync(full);
          if (st.isDirectory()) stack.push(full);
          else if (st.mtimeMs > latestMs) latestMs = st.mtimeMs;
        }
      }
    }
    return latestMs;
  } catch {
    return null;
  }
}

/**
 * The freshness check the monograph tools report, over a connection that writes
 * nothing. Null when the database records no build that can be read.
 */
async function readGraphReport(dbPath: string, cwd: string): Promise<StalenessReport | null> {
  try {
    const { checkStaleness } = await import('@monoes/monograph');
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
    // An immutable open misses what is still only in the write-ahead log.
    const logged =
      existsSync(`${dbPath}-shm`) &&
      existsSync(`${dbPath}-wal`) &&
      statSync(`${dbPath}-wal`).size > 0;
    const db = new DatabaseSync(logged ? dbPath : `file:${dbPath}?immutable=1`, { readOnly: true });
    try {
      const reader = { name: dbPath, prepare: (sql: string) => db.prepare(sql) };
      const report = checkStaleness(reader as never, cwd);
      return report.indexedAt ? report : null;
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

function reportedFreshness(report: StalenessReport, cwd: string): HealthCheck {
  const name = 'Graph freshness';
  const age = `${formatAge(Date.now() - Date.parse(report.indexedAt as string))} ago`;
  const warn = (message: string): HealthCheck => ({
    name,
    status: 'warn',
    message,
    fix: 'mcp__monomind__monograph_build',
  });
  const { indexedCommit, currentCommit, unreflectedFileCount: changed } = report;
  if (currentCommit && indexedCommit !== currentCommit) {
    const behind = commitsSince(cwd, [`${report.indexedRevision}..HEAD`]);
    if (behind > 5) {
      return {
        ...warn(`STALE — ${behind} commits behind (built ${age})`),
        status: 'fail',
      };
    }
    if (behind > 0) return warn(`${behind} commit(s) behind — built ${age}`);
    return warn(`STALE — built at ${indexedCommit}, HEAD is ${currentCommit} (built ${age})`);
  }
  if (changed) {
    const sample = report.unreflectedPaths.slice(0, 3).join(', ');
    return warn(
      `STALE — ${changed} path(s) changed since the build (built ${age}): ${sample}${changed > 3 ? ', …' : ''}`,
    );
  }
  if (report.lastRefreshError) {
    return warn(`Built ${age}, but the last refresh failed: ${report.lastRefreshError}`);
  }
  if (!currentCommit || changed === null) {
    return warn(`Freshness unknown (git cannot compare the graph) — built ${age}`);
  }
  if (report.missingSourceCount) {
    return warn(
      `PARTIAL — ${report.missingSourceCount} source file(s) not indexed (built ${age}): ${report.missingSources[0]}`,
    );
  }
  return { name, status: 'pass', message: `FRESH — built ${age}, 0 commits behind` };
}

/** `git rev-list --count` over `range`; 0 when git cannot say. */
function commitsSince(cwd: string, range: string[]): number {
  try {
    const out = execFileSync('git', ['rev-list', '--count', ...range], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2000,
      cwd,
    }).trim();
    return parseInt(out, 10) || 0;
  } catch {
    return 0;
  }
}

export async function monographFreshnessCore(): Promise<HealthCheck> {
  try {
    const cwd = process.cwd();
    const dbPath = join(monomindDir(cwd), 'monograph.db');
    const lockPath = join(monomindDir(cwd), 'graph', 'build.lock');
    const statsPath = join(monomindDir(cwd), 'graph', 'stats.json');
    const logPath = join(monomindDir(cwd), 'graph', 'build.log');
    const hasDb = existsSync(dbPath);
    if (!hasDb && !existsSync(statsPath)) {
      // No graph yet — but that's one of three very different situations: a
      // build is genuinely still running, one already ran and crashed (e.g.
      // executor.ts's initKnowledgeGraph or monograph-freshen.cjs's detached
      // spawn hit a native-module ABI mismatch), or nothing was ever
      // attempted. Both spawners share this same build.lock/build.log pair,
      // so this one check covers either origin.
      //
      // Lock existence (not freshness) is the right signal here: both
      // spawners write build.lock with their OWN pid (the short-lived parent
      // that immediately exits after spawning a detached child — not the
      // child actually doing the build, so checking that pid's liveness
      // would be checking the wrong process) and unlink it in a `finally`
      // that runs on both success and a thrown/rejected build — so it's only
      // ever left behind while the child is still actually running, or in
      // the rare case of a hard OS-level kill that bypassed the `finally`.
      // A large monorepo's first index can legitimately run well past any
      // fixed "freshness" window, so age must not turn a live build into a
      // false failure report. Neither spawner passes buildAsync an
      // onProgress callback, so a clean run writes nothing to build.log
      // until it's done — there's no heartbeat to check the log against, so
      // this is worded to cover both "still running" and "was killed
      // without cleaning up" rather than asserting liveness that can't
      // actually be confirmed from disk.
      if (existsSync(lockPath)) {
        const ageMs = (() => {
          try {
            return Date.now() - statSync(lockPath).mtimeMs;
          } catch {
            return 0;
          }
        })();
        return {
          name: 'Graph freshness',
          status: 'warn',
          message: `Monograph build in progress, or was interrupted — started ${formatAge(ageMs)} ago`,
        };
      }
      if (existsSync(logPath)) {
        let logTail = '';
        try {
          const raw = readFileSync(logPath, 'utf8');
          // Bound the scan to the last MAX_BUILD_LOG_SCAN_BYTES, not the last
          // 4000 — that window was cutting the actual "Error:"/"Exception:"
          // text out of real Node uncaught-exception dumps. A native-module
          // load failure (e.g. `bindings` walking a dozen candidate .node
          // paths before giving up) prints its message and stack FIRST, then
          // a long list of tried paths — a single such dump easily runs
          // 7-8KB, so a 4000-char tail can land entirely inside the path
          // list and see no error keyword at all, even though the log is
          // nothing but a crash report. 64KB comfortably fits many realistic
          // crash dumps (including chained causes) while still bounding this
          // append-only, never-truncated file for a long-lived project that
          // has failed and retried many times.
          logTail =
            raw.length > MAX_DOCTOR_BUILD_LOG_SCAN_BYTES
              ? raw.slice(-MAX_DOCTOR_BUILD_LOG_SCAN_BYTES)
              : raw;
        } catch {
          /* unreadable log — treat as no evidence, fall through below */
        }
        // build.log only proves a build ran at some point — a *successful*
        // build also writes into it before producing monograph.db, so its
        // mere existence isn't evidence of failure (e.g. monograph.db was
        // deleted afterward, leaving a clean run's log behind). Only treat
        // this as a failure when the tail actually looks error-shaped;
        // otherwise this isn't distinguishable from "never built" and
        // should read that way rather than as an unsupported "fail".
        const classified = logTail ? classifyNativeModuleError(logTail) : null;
        const looksLikeFailure = classified !== null || /error|exception|traceback/i.test(logTail);
        if (looksLikeFailure) {
          let logMtimeMs = 0;
          let logAgeStr = '';
          try {
            logMtimeMs = statSync(logPath).mtimeMs;
            logAgeStr = ` (${formatAge(Date.now() - logMtimeMs)} ago)`;
          } catch {
            /* ignore */
          }
          if (classified) {
            // build.log is append-only (see the comment above), so this
            // failure might be historical — already fixed by a `npm
            // rebuild` that ran after this log entry, just not yet
            // confirmed by a fresh `monograph build`. When the implicated
            // module's own files are demonstrably newer than the log entry,
            // that's concrete on-disk evidence it was touched since, so
            // soften to a warning instead of asserting it's still broken.
            // No evidence either way (can't resolve the module, or its
            // files are no newer) falls through to the unchanged 'fail'.
            const pkgName = extractNativeModulePackageName(logTail);
            const moduleMs = pkgName ? findNativeModuleLastModifiedMs(pkgName, cwd) : null;
            if (pkgName && moduleMs !== null && moduleMs > logMtimeMs) {
              return {
                name: 'Graph freshness',
                status: 'warn',
                message:
                  `${classified}${logAgeStr} — but \`${pkgName}\` was modified more recently ` +
                  `(${formatAge(Date.now() - moduleMs)} ago) than this log entry, so it may ` +
                  'already be fixed. Run monograph build to confirm.',
                fix: 'mcp__monomind__monograph_build',
              };
            }
          }
          return classified
            ? { name: 'Graph freshness', status: 'fail', message: `${classified}${logAgeStr}` }
            : {
                name: 'Graph freshness',
                status: 'fail',
                message: `Monograph build failed${logAgeStr} — see .monomind/graph/build.log for details`,
                fix: 'cat .monomind/graph/build.log',
              };
        }
      }
      return {
        name: 'Graph freshness',
        status: 'warn',
        message: 'No monograph graph built yet',
        fix: 'mcp__monomind__monograph_build',
      };
    }
    // Deliberately NOT folding build.lock's mtime into this — a lock only
    // means "a build started," not "the graph was built at this time," and
    // counting it here would report a stale graph as freshly-built the
    // moment a rebuild kicks off, before it's actually produced anything.
    let buildMs = 0;
    if (hasDb) {
      try {
        buildMs = Math.max(buildMs, statSync(dbPath).mtimeMs);
      } catch {
        /* ignore */
      }
    }
    try {
      buildMs = Math.max(buildMs, statSync(statsPath).mtimeMs);
    } catch {
      /* ignore */
    }
    if (buildMs === 0)
      return {
        name: 'Graph freshness',
        status: 'warn',
        message: 'Graph exists but build time unknown',
      };

    const report = hasDb ? await readGraphReport(dbPath, cwd) : null;
    if (report) return reportedFreshness(report, cwd);

    // No build record to compare with: go by when the graph was written.
    const buildIso = new Date(buildMs).toISOString();
    const commitsBehind = commitsSince(cwd, [`--since=${buildIso}`, 'HEAD']);

    const ageStr = `${formatAge(Date.now() - buildMs)} ago`;
    if (commitsBehind === 0)
      return {
        name: 'Graph freshness',
        status: 'pass',
        message: `FRESH — built ${ageStr}, 0 commits behind`,
      };
    if (commitsBehind <= 5)
      return {
        name: 'Graph freshness',
        status: 'warn',
        message: `${commitsBehind} commit(s) behind — built ${ageStr}`,
        fix: 'mcp__monomind__monograph_build',
      };
    return {
      name: 'Graph freshness',
      status: 'fail',
      message: `STALE — ${commitsBehind} commits behind (built ${ageStr})`,
      fix: 'mcp__monomind__monograph_build',
    };
  } catch {
    return { name: 'Graph freshness', status: 'warn', message: 'Could not check graph freshness' };
  }
}
