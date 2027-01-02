#!/usr/bin/env node
// Free, offline proof that every task's hidden check discriminates:
//   1. on the untouched fixture + overlay the check must FAIL (non-zero);
//   2. with the reference solution (real/reference/<task-id>.patch, `patch -p1 -E`) applied it must PASS;
//   3. optionally (default on for tasks-new / tasks-memory, or --check-init-noise) with simulated
//      `monomind init` + `monograph build` files present, the reference check must STILL PASS.
// Spawns no agent and spends nothing. Needs pinned slices fetched (fetch.mjs) for slice:* tasks.
//
//   node tests/eval/ab/real/verify.mjs [--tasks DIR] [--only id,id] [--check-init-noise]
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fixtureDir } from './slices.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const AB = resolve(HERE, '..');
const argv = process.argv.slice(2);
const flag = (n) => argv.includes(n);
const opt = (n, d) => (argv.includes(n) ? argv[argv.indexOf(n) + 1] : d);

const defaultDirs = ['tasks-real', 'tasks-hard', 'tasks-new', 'tasks-memory']
  .map((d) => join(AB, d))
  .filter((d) => existsSync(d));
const tasksDirs = argv.includes('--tasks') ? [resolve(opt('--tasks'))] : defaultDirs;
const only = opt('--only')?.split(',');
const forceInitNoise = flag('--check-init-noise');

const tasks = tasksDirs
  .flatMap((dir) =>
    readdirSync(dir)
      .filter((f) => f.endsWith('.json'))
      .sort()
      .map((f) => ({
        dir,
        task: JSON.parse(readFileSync(join(dir, f), 'utf8')),
      })),
  )
  .filter(({ task }) => !only || only.includes(task.id));

/** Simulate files written by `monomind init` and `monograph build` (carrying stale symbol names). */
function writeInitAndMonographNoise(ws, taskId) {
  for (const [rel, body] of [
    ['.monomind/monograph.db', `monograph index for ${taskId} old-symbol function-uncurry-this`],
    ['.monomind/metrics/second-brain.jsonl', '{"ts":1,"arm":"on","injected":true,"tokens":42}\n'],
    ['.monomind/memory/core.md', '# Core memory\n- project notes\n'],
    ['.claude/settings.json', '{"hooks":{}}\n'],
    ['.mcp.json', '{"mcpServers":{"monomind":{"command":"npx"}}}\n'],
    ['CLAUDE.md', '# Monomind project instructions\n'],
    ['AGENTS.md', '# Agents\n'],
    ['GEMINI.md', '# Gemini\n'],
    ['.git/HEAD', 'ref: refs/heads/main\n'],
  ]) {
    const p = join(ws, rel);
    if (existsSync(p)) continue;
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, body, 'utf8');
  }
}

function runCheck(task, patchFile, withInitNoise = false) {
  const ws = mkdtempSync(join(tmpdir(), `mm-ab-verify-${task.id}-`));
  try {
    cpSync(fixtureDir(task.fixture, AB), ws, { recursive: true });
    if (patchFile) {
      const p = spawnSync('patch', ['-p1', '-E', '-s', '-i', patchFile], {
        cwd: ws,
        encoding: 'utf8',
      });
      if (p.status !== 0) return { status: 'patch-failed', out: p.stdout + p.stderr };
    }
    if (withInitNoise) writeInitAndMonographNoise(ws, task.id);
    cpSync(join(AB, task.check.overlay), ws, { recursive: true });
    const [cmd, ...args] = task.check.command;
    const c = spawnSync(cmd, args, {
      cwd: ws,
      encoding: 'utf8',
      timeout: (task.check.timeoutS ?? 60) * 1000,
    });
    return { status: c.status, out: (c.stdout ?? '') + (c.stderr ?? '') };
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
}

let bad = 0;
for (const { dir, task: t } of tasks) {
  const patch = join(HERE, 'reference', `${t.id}.patch`);
  const before = runCheck(t, null, false);
  const failsBefore = before.status !== 0 && before.status !== null;
  let after = null;
  let withNoise = null;
  const checkNoise = forceInitNoise || dir.endsWith('tasks-new') || dir.endsWith('tasks-memory');
  if (existsSync(patch)) {
    after = runCheck(t, patch, false);
    if (checkNoise && after.status === 0) withNoise = runCheck(t, patch, true);
  }
  const passesAfter = after?.status === 0;
  const passesNoise = !checkNoise || withNoise?.status === 0;
  const ok = failsBefore && passesAfter && passesNoise;
  if (!ok) bad++;
  console.log(
    `${ok ? 'ok  ' : 'FAIL'} ${t.id.padEnd(36)} before: exit ${before.status} (!=0)  ref: ${
      after ? `exit ${after.status} (0)` : 'no patch'
    }${checkNoise ? `  init-noise: ${withNoise ? `exit ${withNoise.status}` : 'skip'}` : ''}`,
  );
  if (!ok && after && !passesAfter) console.log(after.out.split('\n').slice(0, 12).join('\n'));
  if (!ok && withNoise && !passesNoise)
    console.log(withNoise.out.split('\n').slice(0, 12).join('\n'));
}
console.log(`\n${tasks.length - bad}/${tasks.length} verified`);
process.exit(bad ? 1 : 0);
