#!/usr/bin/env node
/**
 * Run the node:test suite and FAIL if it ran nothing.
 *
 * `node --test <glob>` exits 0 when the glob matches no files. On Windows that
 * is not hypothetical: npm runs scripts through cmd.exe, which does not treat
 * single quotes as quoting, so `--test 'tests/*.test.*'` reached node with the
 * quotes still attached, matched nothing, and reported:
 *
 *     # tests 0
 *     # pass 0
 *     # fail 0
 *     exit 0
 *
 * A green suite that executed nothing is worse than a red one — it reads as
 * coverage while providing none, and it is exactly what let monodesign look
 * like it passed on Windows during the CI probe.
 *
 * Also scopes the test run to a throwaway TMPDIR and sweeps any detached
 * headless Chrome/Edge process launched with a `--user-data-dir=` under it on
 * exit or signal, so a test failure, timeout, or interrupt cannot leak test
 * browsers or profile directories.
 */
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';

const PATTERNS = ['tests/*.test.*', 'tests/lib/*.test.*'];

// Callers pass through extra node:test flags, e.g. --test-skip-pattern.
const passthrough = process.argv.slice(2);

const runTmpDir = mkdtempSync(join(tmpdir(), 'md-'));
let cleaned = false;

function sweepRunBrowsers(dir) {
  if (process.platform === 'win32') return;
  const roots = new Set([dir]);
  try {
    roots.add(realpathSync(dir));
  } catch {
    /* dir may already be gone */
  }
  const prefixes = [...roots].flatMap((r) => [
    `--user-data-dir=${r}${sep}`,
    `--user-data-dir=${r}`,
  ]);

  let psOut = '';
  try {
    psOut = execFileSync('ps', ['-Aww', '-o', 'pid=,args='], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return;
  }

  for (const line of psOut.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const sp = trimmed.search(/\s/);
    if (sp < 1) continue;
    const pid = Number.parseInt(trimmed.slice(0, sp), 10);
    if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) continue;
    const args = trimmed.slice(sp + 1);
    const matched = prefixes.some((prefix) => {
      const idx = args.indexOf(prefix);
      if (idx === -1) return false;
      const after = args[idx + prefix.length];
      return (
        prefix.endsWith(sep) ||
        after === undefined ||
        after === ' ' ||
        after === '\t' ||
        after === sep
      );
    });
    if (!matched) continue;
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      /* not a group leader or already gone */
    }
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* already gone */
    }
  }
}

function cleanupRunTmp() {
  if (cleaned) return;
  cleaned = true;
  sweepRunBrowsers(runTmpDir);
  try {
    rmSync(runTmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch {
    /* best-effort */
  }
}

const childEnv = { ...process.env, TMPDIR: runTmpDir };
if (process.platform === 'win32') {
  childEnv.TMP = runTmpDir;
  childEnv.TEMP = runTmpDir;
}

const child = spawn(
  process.execPath,
  ['--experimental-strip-types', '--test', ...passthrough, ...PATTERNS],
  { stdio: ['inherit', 'pipe', 'inherit'], env: childEnv },
);

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    try {
      child.kill(sig);
    } catch {
      /* already dead */
    }
    cleanupRunTmp();
    process.exit(sig === 'SIGINT' ? 130 : 143);
  });
}

let stdout = '';
child.stdout.on('data', (chunk) => {
  stdout += chunk;
  process.stdout.write(chunk);
});

child.on('close', (code, signal) => {
  cleanupRunTmp();

  if (signal) {
    console.error(`\nTest runner terminated by signal ${signal}`);
    process.exit(1);
  }

  // Summary line. node:test picks its default reporter by Node version and
  // TTY-ness, and the two shapes differ: the tap reporter prints "# tests
  // 1027", the spec reporter prints "\u2139 tests 1027". Matching only the TAP
  // form made this wrapper fail every local run on a Node that defaults to
  // spec — 0 failures, "the suite did not complete" — while passing in CI on
  // Node 22. Accept either; absence of both still means the runner never got
  // far enough to summarise, which is itself a failure.
  const match = /^(?:#|\u2139) tests (\d+)$/m.exec(stdout);
  if (!match) {
    console.error(
      '\nCould not find a "# tests N" summary in the runner output — ' +
      'the suite did not complete. Treating as failure.',
    );
    process.exit(1);
  }

  const total = Number(match[1]);
  if (total === 0) {
    console.error(
      `\nThe test runner executed 0 tests and would have exited ${code}.\n` +
      `Patterns: ${PATTERNS.join(', ')} (resolved from ${process.cwd()})\n` +
      'A suite that runs nothing must not report success. Check that the ' +
      'patterns still match — on Windows, single-quoted globs reach node ' +
      'with the quotes attached and match nothing.',
    );
    process.exit(1);
  }

  process.exit(code ?? 1);
});
