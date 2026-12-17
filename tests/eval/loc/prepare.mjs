#!/usr/bin/env node
// Free preparation step of the localisation eval (#892). For every task in
// task-spec.json: a snapshot of this repository at the fix's parent commit
// (`git archive`, so no later history), stripped of agent instruction and
// config files, committed as a single fresh commit, with a monograph graph
// built by this checkout's CLI under a throwaway HOME. From the graph and the
// fix's diff it derives the gold functions, then writes the redacted prompt
// and the gold sets to tasks.json. Spends no money; needs `gh` only for issue
// texts not yet in tasks.json.
//
//   node tests/eval/loc/prepare.mjs                 # every task, reusing built snapshots
//   node tests/eval/loc/prepare.mjs --only i40,i50  # a subset
//   node tests/eval/loc/prepare.mjs --rebuild       # rebuild snapshots that exist
//   node tests/eval/loc/prepare.mjs --spec task-spec-hard.json --out tasks-hard.json   # the harder set
//
//   --spec F    task spec (default task-spec.json); --out F  tasks file (default tasks.json)
//               Both are resolved against this directory. Snapshots are shared (one per issue).
//
//   LOC_CACHE   snapshot directory (default <os.tmpdir()>/mm-loc-892)
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { ANSWER_INSTRUCTIONS, isGoldPath, leakReport, redact } from './lib.mjs';
import { CACHE, isolatedEnv, STRIP } from './sandbox.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..', '..', '..');
const CLI = join(ROOT, 'packages/@monomind/cli/bin/cli.js');

const argv = process.argv.slice(2);
const opt = (n) => (argv.includes(n) ? argv[argv.indexOf(n) + 1] : undefined);
const only = opt('--only')?.split(',');
const TASKS = resolve(HERE, opt('--out') ?? 'tasks.json');
const SPEC = resolve(HERE, opt('--spec') ?? 'task-spec.json');
const rebuild = argv.includes('--rebuild');

const git = (args, opts = {}) =>
  execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 1 << 28, ...opts });

function issueText(n) {
  const j = JSON.parse(
    execFileSync('gh', ['issue', 'view', String(n), '--json', 'title,body'], { encoding: 'utf8' }),
  );
  return { title: j.title, body: j.body ?? '' };
}

/** Old-side line ranges a diff touched, per file ([a, b] inclusive; an insertion at a is [a+0.5, a+0.5]). */
function changedRanges(parent, fix, file) {
  const out = [];
  const diff = git(['diff', '-U0', parent, fix, '--', file]);
  for (const m of diff.matchAll(/^@@ -(\d+)(?:,(\d+))? \+/gm)) {
    const a = Number(m[1]);
    const n = m[2] === undefined ? 1 : Number(m[2]);
    out.push(n === 0 ? [a + 0.5, a + 0.5] : [a, a + n - 1]);
  }
  return out;
}

/** Innermost Function/Method/Constructor nodes of the parent graph that a range of the diff touches. */
function goldFunctions(db, parent, fix, files) {
  const q = db.prepare(
    "SELECT name, file_path, start_line, end_line FROM nodes WHERE file_path = ? AND label IN ('Function','Method','Constructor') AND start_line IS NOT NULL AND end_line IS NOT NULL",
  );
  const gold = [];
  for (const file of files) {
    const nodes = q.all(file);
    const hit = new Map();
    for (const [a, b] of changedRanges(parent, fix, file)) {
      const touching = nodes.filter((n) => n.start_line <= b && n.end_line >= a);
      // innermost only: drop a node that strictly contains another touching node
      for (const n of touching)
        if (
          !touching.some(
            (o) =>
              o !== n &&
              o.start_line >= n.start_line &&
              o.end_line <= n.end_line &&
              o.end_line - o.start_line < n.end_line - n.start_line,
          )
        )
          hit.set(`${n.name}@${n.start_line}`, n);
    }
    for (const n of hit.values())
      gold.push({ file, name: n.name, start: n.start_line, end: n.end_line });
  }
  return gold;
}

function buildSnapshot(task, dir) {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  execFileSync('sh', ['-c', `git archive "${task.parent}" | tar -x -C "${dir}"`], { cwd: ROOT });
  for (const p of STRIP) rmSync(join(dir, p), { recursive: true, force: true });
  // the hooks resolve @monoes/monograph from the project; node_modules is gitignored, so no search sees it
  mkdirSync(join(dir, 'node_modules/@monoes'), { recursive: true });
  symlinkSync(
    join(ROOT, 'packages/@monomind/monograph'),
    join(dir, 'node_modules/@monoes/monograph'),
  );
  const g = (...a) =>
    execFileSync('git', ['-c', 'user.name=loc', '-c', 'user.email=loc@example.invalid', ...a], {
      cwd: dir,
      stdio: 'ignore',
      env: {
        ...process.env,
        GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z',
        GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
      },
    });
  g('init', '-q');
  g('add', '-A');
  g('commit', '-q', '-m', 'snapshot');
  const iso = isolatedEnv(CACHE);
  try {
    execFileSync(process.execPath, [CLI, 'monograph', 'build'], {
      cwd: dir,
      env: iso.env,
      stdio: ['ignore', 'ignore', 'pipe'],
      timeout: 900_000,
    });
  } finally {
    rmSync(iso.home, { recursive: true, force: true });
  }
  // keep only the graph: reports and other build output would hand graph facts to every arm
  for (const e of readdirSync(join(dir, '.monomind')))
    if (e !== 'monograph.db') rmSync(join(dir, '.monomind', e), { recursive: true, force: true });
}

const spec = JSON.parse(readFileSync(SPEC, 'utf8')).tasks;
const prev = existsSync(TASKS) ? JSON.parse(readFileSync(TASKS, 'utf8')).tasks : [];
const byId = new Map(prev.map((t) => [t.id, t]));
mkdirSync(CACHE, { recursive: true });

for (const s of spec) {
  const id = `i${s.issue}`;
  if (only && !only.includes(id)) continue;
  const fix = git(['rev-parse', s.fix]).trim();
  const parent = git(['rev-parse', `${fix}^`]).trim();
  const old = byId.get(id);
  const raw = old?.raw ?? issueText(s.issue);
  const status = git(['diff', '--name-status', parent, fix]).trim().split('\n');
  const goldFiles = status
    .map((l) => l.split('\t'))
    .filter(([st, p]) => !st.startsWith('A') && isGoldPath(p))
    .map(([, p]) => p);
  const task = { id, issue: s.issue, fix, parent, goldFiles };
  const dir = join(CACHE, 'snap', id);
  const t0 = Date.now();
  if (rebuild || !existsSync(join(dir, '.monomind/monograph.db'))) buildSnapshot(task, dir);
  const db = new DatabaseSync(join(dir, '.monomind/monograph.db'), { readOnly: true });
  let functions;
  try {
    functions = goldFunctions(db, parent, fix, goldFiles);
  } finally {
    db.close();
  }
  const red = redact(`# ${raw.title}\n\n${raw.body}`, {
    goldFiles,
    symbols: functions.map((f) => f.name),
  });
  const symbols = functions.map((f) => f.name);
  const leaks = leakReport(red.text, { goldFiles, symbols });
  byId.set(id, {
    ...task,
    goldFunctions: functions,
    raw,
    prompt: `${red.text}\n\n---\n${ANSWER_INSTRUCTIONS}`,
    redacted: red.removed,
    // what redaction left of the answer (hand-check list; empty is the goal)
    leaks,
    // the harder variant: the issue title alone
    promptTitle: `${redact(`# ${raw.title}`, { goldFiles, symbols: functions.map((f) => f.name) }).text}\n\n---\n${ANSWER_INSTRUCTIONS}`,
  });
  console.log(
    `${id}: ${goldFiles.length} files, ${functions.length} functions, ${red.removed.length} redactions, ${((Date.now() - t0) / 1000).toFixed(0)}s`,
  );
  if (leaks.files.length || leaks.symbols.length)
    console.log(
      `  CHECK BY HAND, still in the prompt: files ${leaks.files.join(', ') || '-'}; symbols ${leaks.symbols.join(', ') || '-'}`,
    );
  const tasks = spec.map((x) => byId.get(`i${x.issue}`)).filter(Boolean);
  writeFileSync(
    TASKS,
    `${JSON.stringify({ schema: 'monomind.loc-eval-tasks/v1', tasks }, null, 2)}\n`,
  );
}
