#!/usr/bin/env node
/**
 * Size and recall of affected-test selection on tests that failed in CI (#889).
 *
 * Ground truth: for a failed `Tests` run, the test files its log reports as
 * failing, against the diff from the nearest ancestor commit whose run passed.
 * CI failures include flaky and platform-only ones; see `summary` subsets.
 *
 * Offline reproduction (needs no network, login or key). The 83 cases of the
 * last collection are committed in eval/test-selection-ci-failures.json. Build
 * monograph first (`pnpm --filter @monoes/monograph run build`), then use a
 * throwaway clone of a repository that holds the cases' commits: the run checks
 * it out over and over and appends to its .git/info/exclude.
 *
 *   git clone --no-checkout --local <repository> <clone>
 *   git -C <clone> fetch <repository> '+refs/*:refs/orig/*'   # the remote-tracking branches too
 *   node scripts/eval-test-selection.mjs run --repo <clone> \
 *     --cases eval/test-selection-ci-failures.json --out results.json \
 *     [--before <dist/src/index.js of the version to compare>] [--limit <cases>]
 *
 * A case whose base or head commit is not in the clone is skipped and counted
 * (`skippedCases` in the output); with `--remote <url>` it is fetched first
 * (that one needs the network). The last line printed is the answer in short:
 * cases scored, median files selected, its share of all test files, and recall
 * of the failing tests over the whole selection and its first 5, 10 and 20.
 * Pass `--coverage <dir>` with per-test coverage reports (lcov or V8 JSON) to
 * copy to `<clone>/.monomind/test-coverage` before the run, so the coverage tier
 * is exercised; without reports that tier finds nothing.
 *
 * To collect new cases from CI (needs `gh` logged in; read-only):
 *   gh run list --workflow Tests --status failure --limit 200 \
 *     --json databaseId,headSha,headBranch > failed.json
 *   gh run list --workflow Tests --status success --limit 1000 --json headSha > green.json
 *   gh run view <id> --log-failed > <logs>/<id>.log      (for each failed run)
 *
 *   node scripts/eval-test-selection.mjs collect --repo <clone> --runs failed.json \
 *     --green green.json --logs <logs> [--remote <url>] --out cases.json
 */

import { execFileSync } from 'node:child_process';
import { appendFileSync, cpSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const [mode, ...rest] = process.argv.slice(2);
const args = {};
for (let i = 0; i < rest.length; i += 2) args[rest[i].replace(/^--/, '')] = rest[i + 1];

const readJson = (path) => JSON.parse(readFileSync(path, 'utf-8'));
const git = (...command) =>
  execFileSync('git', ['-C', resolve(args.repo), ...command], {
    encoding: 'utf-8',
    maxBuffer: 256 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
const succeeds = (...command) => {
  try {
    git(...command);
    return true;
  } catch {
    return false;
  }
};

// `gh` prints the escape byte of a colour code as the two characters `^[`.
const ANSI = new RegExp(`(?:${String.fromCharCode(27)}|\\^\\[)\\[[0-9;]*m`, 'g');
const FAIL = /\bFAIL\s+(?:\|[^|]+\|\s+)?(\S+\.(?:test|spec)\.[cm]?[jt]sx?)\b/;

/** `[job, path as printed]` of every failing test file a log names. */
function failuresIn(log) {
  const found = new Map();
  for (const line of log.split('\n')) {
    const [job, , ...message] = line.replace(ANSI, '').split('\t');
    const match = FAIL.exec(message.join('\t'));
    if (match) found.set(`${job}\0${match[1]}`, [job, match[1]]);
  }
  return [...found.values()];
}

/** The repository path a job's printed path stands for, at `files`. */
function repositoryPath(files, job, path) {
  const name = job.split(' ')[0].toLowerCase();
  const prefixes = name === 'root' ? [''] : [`packages/@monomind/${name}/`, `packages/@monoes/${name}/`, ''];
  return prefixes.map((p) => `${p}${path}`).find((p) => files.has(p));
}

function collect() {
  const green = new Set(readJson(args.green).map((r) => r.headSha));
  const cases = new Map();
  const skipped = { noTestFailure: 0, missingCommit: 0, passedOnRerun: 0, noGreenBase: 0 };
  for (const run of readJson(args.runs)) {
    const logPath = join(args.logs, `${run.databaseId}.log`);
    const failures = existsSync(logPath) ? failuresIn(readFileSync(logPath, 'utf-8')) : [];
    if (failures.length === 0) {
      skipped.noTestFailure++;
      continue;
    }
    const head = run.headSha;
    if (!succeeds('cat-file', '-e', `${head}^{commit}`)) {
      if (!args.remote || !succeeds('fetch', '-q', '--no-tags', args.remote, head)) {
        skipped.missingCommit++;
        continue;
      }
    }
    if (green.has(head)) {
      skipped.passedOnRerun++;
      continue;
    }
    const base = git('rev-list', '--topo-order', '--max-count=400', head)
      .split('\n')
      .find((sha) => green.has(sha));
    if (!base) {
      skipped.noGreenBase++;
      continue;
    }
    const files = new Set(git('ls-tree', '-r', '--name-only', head).split('\n'));
    const failed = [
      ...new Set(failures.flatMap(([job, path]) => repositoryPath(files, job, path) ?? [])),
    ].sort();
    if (failed.length === 0) {
      skipped.noTestFailure++;
      continue;
    }
    // Pushes that fail the same way from the same base are one case: keep the first run.
    const key = `${base}\0${failed.join('\0')}`;
    const old = cases.get(key);
    if (!old || run.databaseId < old.run) cases.set(key, { run: run.databaseId, base, head, failed });
  }
  const list = [...cases.values()].sort((a, b) => a.run - b.run);
  writeFileSync(args.out, `${JSON.stringify({ skipped, cases: list }, null, 1)}\n`);
  console.log(`${list.length} cases`, skipped);
}

const CAPS = [5, 10, 15, 20, 40];

/** Hits of `selected` (in the order listed) among `failed`, whole and capped. */
function measure(selected, failed) {
  const hits = (list) => failed.filter((f) => list.includes(f)).length;
  return {
    selected: selected.length,
    failing: failed.length,
    all: hits(selected),
    at: Object.fromEntries(CAPS.map((k) => [k, hits(selected.slice(0, k))])),
  };
}

const mean = (values) => values.reduce((a, b) => a + b, 0) / (values.length || 1);
const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] ?? 0;
const round = (value) => Math.round(value * 1000) / 1000;

/** Pooled and per-case recall and precision of one variant over some cases. */
function aggregate(rows, variant, wanted) {
  const scored = rows.flatMap((row) => {
    const failed = row.failed.filter((f) => wanted(f, row));
    return failed.length ? [{ row, m: measure(row[variant], failed) }] : [];
  });
  const at = (k) => (m) => (k === 'all' ? m.all : m.at[k]);
  const recall = (k) => ({
    pooled: round(
      scored.reduce((n, s) => n + at(k)(s.m), 0) / scored.reduce((n, s) => n + s.m.failing, 0),
    ),
    perCase: round(mean(scored.map((s) => at(k)(s.m) / s.m.failing))),
  });
  const precision = (k) =>
    round(
      mean(
        scored.map((s) => {
          const listed = k === 'all' ? s.m.selected : Math.min(k, s.m.selected);
          return listed ? at(k)(s.m) / listed : 0;
        }),
      ),
    );
  return {
    cases: scored.length,
    failingTests: scored.reduce((n, s) => n + s.m.failing, 0),
    medianSelected: median(scored.map((s) => s.m.selected)),
    medianShareOfAllTests: round(median(scored.map((s) => s.m.selected / s.row.testFiles))),
    recall: Object.fromEntries(['all', ...CAPS].map((k) => [k, recall(k)])),
    precision: Object.fromEntries(['all', 15, 20].map((k) => [k, precision(k)])),
  };
}

function summarise(rows, variants) {
  const bases = new Map();
  for (const row of rows) {
    for (const f of row.failed) bases.set(f, (bases.get(f) ?? new Set()).add(row.base));
  }
  // Failing from three or more unrelated bases: more likely flaky than caused by the diff.
  const flaky = new Set([...bases].filter(([, b]) => b.size >= 3).map(([f]) => f));
  const subsets = {
    all: () => true,
    withoutRecurring: (f) => !flaky.has(f),
    unchangedTests: (f, row) => !row.changed.includes(f),
    unchangedWithoutRecurring: (f, row) => !flaky.has(f) && !row.changed.includes(f),
    diffsUpTo30Files: (f, row) => row.changed.length <= 30,
    diffsUpTo30FilesUnchangedWithoutRecurring: (f, row) =>
      row.changed.length <= 30 && !flaky.has(f) && !row.changed.includes(f),
  };
  const tiers = {};
  for (const row of rows) {
    for (const f of row.failed) tiers[row.tiers[f] ?? 'missed'] = (tiers[row.tiers[f] ?? 'missed'] ?? 0) + 1;
  }
  return {
    recurringFailures: [...flaky].sort(),
    tierOfFailingTests: tiers,
    subsets: Object.fromEntries(
      Object.entries(subsets).map(([name, wanted]) => [
        name,
        Object.fromEntries(variants.map((v) => [v, aggregate(rows, v, wanted)])),
      ]),
    ),
  };
}

/** The numbers worth comparing between runs, on one line per variant. */
function shortAnswer({ subsets }, skipped) {
  const lines = [`skipped cases (commit not in the clone): ${skipped.missingCommit}`];
  for (const [variant, a] of Object.entries(subsets.all)) {
    const r = a.recall;
    lines.push(
      `${variant}: ${a.cases} cases, ${a.failingTests} failing tests, median ${a.medianSelected} files ` +
        `selected (${round(a.medianShareOfAllTests * 100)}% of all test files), recall ` +
        `all ${r.all.pooled}, @5 ${r[5].pooled}, @10 ${r[10].pooled}, @20 ${r[20].pooled}`,
    );
  }
  return lines.join('\n');
}

async function run() {
  const load = (path) => import(pathToFileURL(resolve(path)).href);
  const after = await load(new URL('../dist/src/index.js', import.meta.url).pathname);
  const before = args.before ? await load(args.before) : null;
  const root = resolve(args.repo);
  const rows = [];
  // What a build writes must not count as part of a change. Nothing is deleted.
  appendFileSync(join(root, '.git', 'info', 'exclude'), '.monomind/\nGRAPH_REPORT.md\n');
  if (args.coverage) cpSync(resolve(args.coverage), join(root, '.monomind', 'test-coverage'), { recursive: true });
  const skippedCases = { missingCommit: 0 };
  const limit = args.limit ? Number(args.limit) : Number.POSITIVE_INFINITY;
  for (const c of readJson(args.cases).cases) {
    if (rows.length >= limit) break;
    const have = (sha) => succeeds('cat-file', '-e', `${sha}^{commit}`);
    const present = [c.base, c.head].every(
      (sha) => have(sha) || (args.remote && succeeds('fetch', '-q', '--no-tags', args.remote, sha)),
    );
    if (!present) {
      skippedCases.missingCommit++;
      continue;
    }
    git('checkout', '-q', '-f', '--detach', c.head);
    await after.buildAsync(root, { codeOnly: true, onProgress: () => {} });
    const db = after.openDb(join(root, '.monomind', 'monograph.db'), { fileMustExist: true });
    try {
      const input = { baseBranch: c.base };
      const now = await after.detectMonographChanges(db, input, root);
      if (now.error) throw new Error(now.error);
      const row = {
        ...c,
        changed: now.changedFiles,
        omittedFiles: now.omittedFiles,
        // Leftovers of another commit would show up here.
        untracked: now.untrackedFiles,
        testFiles: git('ls-files')
          .split('\n')
          .filter((f) => /\.(test|spec)\.[cm]?[jt]sx?$/.test(f)).length,
        after: now.affectedTests,
        tiers: Object.fromEntries(
          now.rankedTests.filter((t) => c.failed.includes(t.filePath)).map((t) => [t.filePath, t.tier]),
        ),
      };
      if (before) {
        row.before = (await before.detectMonographChanges(db, input, root)).affectedTests;
      }
      rows.push(row);
      const hit = (list) => c.failed.filter((f) => list.includes(f)).length;
      console.log(
        `${c.run} files=${row.changed.length} failed=${c.failed.length} ` +
          `before=${row.before ? `${hit(row.before)}/${row.before.length}` : '-'} ` +
          `after=${hit(row.after)}/${row.after.length}`,
      );
    } finally {
      after.closeDb(db);
    }
  }
  const variants = before ? ['before', 'after'] : ['after'];
  const summary = summarise(rows, variants);
  writeFileSync(args.out, `${JSON.stringify({ skippedCases, summary, rows }, null, 1)}\n`);
  console.log(JSON.stringify(summary, null, 1));
  console.log(shortAnswer(summary, skippedCases));
}

if (mode === 'collect') collect();
else if (mode === 'run') await run();
else {
  console.error('usage: eval-test-selection.mjs collect|run … (see the file header)');
  process.exit(1);
}
