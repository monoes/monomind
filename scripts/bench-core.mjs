#!/usr/bin/env node
// Speed baseline: what a user waits for. Prints JSON on stdout, progress on stderr.
// Usage: node scripts/bench-core.mjs [--runs 10] [--cli <bin/cli.js>] [--fixture <src dir>]
//          [--only <regex>] [--full]     (--full adds doctor and a forced graph build)
// Everything runs in a throwaway HOME and project under the temp dir (left there).
// cpuMs is user+sys of the process and the children it waits for (bash `times`);
// detached children (graph rebuild, dashboard, embed catch-up) are not counted.
// Needs bash, sh, git, perl, Node >= 22.15, and a built CLI. macOS and Linux.
import { execFileSync, spawn } from 'node:child_process';
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { loadavg, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = resolve(fileURLToPath(new URL('..', import.meta.url)));
const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i < 0 ? dflt : process.argv[i + 1];
};
const RUNS = Number(arg('runs', 10));
const FULL = process.argv.includes('--full');
const ONLY = new RegExp(arg('only', '.'));
const CLI = resolve(arg('cli', join(repo, 'packages/@monomind/cli/bin/cli.js')));
const FIXTURE = resolve(arg('fixture', join(repo, 'packages/@monomind/monograph/src')));

// --- isolated HOME and project ---------------------------------------------
const root = mkdtempSync(join(tmpdir(), 'mm-bench-'));
const env = { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR ?? tmpdir(), LANG: 'C.UTF-8' };
for (const [k, v] of Object.entries({
  HOME: 'home',
  XDG_DATA_HOME: 'home/data',
  XDG_STATE_HOME: 'home/state',
  XDG_CONFIG_HOME: 'home/config',
  XDG_CACHE_HOME: 'home/cache',
  XDG_RUNTIME_DIR: 'home/run',
})) {
  env[k] = join(root, v);
  mkdirSync(env[k], { recursive: true, mode: 0o700 });
}
// No dashboard server, no first-use downloads, no crash reports.
Object.assign(env, { MONOMIND_NO_UPDATE_CHECK: '1', MONOMIND_DASHBOARD: '0', CI: '' });
const proj = join(root, 'proj');
cpSync(FIXTURE, join(proj, 'src'), { recursive: true });
const git = (...a) =>
  execFileSync('git', ['-c', 'user.email=b@b', '-c', 'user.name=b', ...a], {
    cwd: proj,
    env,
    stdio: 'ignore',
  });
git('init', '-q');
git('add', '-A');
git('commit', '-qm', 'fixture');
// The hooks must load the graph package of the CLI under test, not whatever an
// npx cache or a global install on this machine holds.
env.npm_config_cache = join(root, 'npm-cache');
env.npm_config_prefix = join(root, 'npm-prefix');
mkdirSync(join(proj, 'node_modules', '@monoes'), { recursive: true });
symlinkSync(
  realpathSync(join(CLI, '../../node_modules/@monoes/monograph')),
  join(proj, 'node_modules', '@monoes', 'monograph'),
);
appendFileSync(join(proj, '.git', 'info', 'exclude'), 'node_modules\n');
process.stderr.write(`bench: ${root}\n`);
execFileSync('node', [CLI, 'init', '--yes'], { cwd: proj, env, stdio: 'ignore' });
// SessionStart would run `npx monomind@latest doctor --fix` in the background and
// swap the helpers under test for the released ones: mark it as just done.
mkdirSync(join(proj, '.monomind'), { recursive: true });
writeFileSync(
  join(proj, '.monomind', 'helpers-heal-check.json'),
  JSON.stringify({ ts: Date.now() }),
);
// Small knowledge base, so `doc search` has something to rank.
mkdirSync(join(proj, 'notes'));
for (let i = 0; i < 20; i++) {
  writeFileSync(
    join(proj, 'notes', `n${i}.md`),
    `# Note ${i}\n\nThe build lock and incremental graph build, case ${i}.\n`,
  );
}
execFileSync('node', [CLI, 'doc', 'ingest', 'notes'], { cwd: proj, env, stdio: 'ignore' });
// `init` leaves a graph build / embedding catch-up running; wait until it is gone.
function settle() {
  for (let i = 0; i < 180; i++) {
    try {
      execFileSync('pgrep', ['-f', root], { stdio: 'ignore' });
    } catch {
      return;
    }
    execFileSync('sleep', ['1']);
  }
  process.stderr.write('bench: background processes of the fixture are still running\n');
}
settle();

// --- counting preload: one JSON line per node process ------------------------
const preload = join(root, 'count.cjs');
writeFileSync(
  preload,
  `
const fs = require('fs'), cp = require('child_process'), mod = require('module');
const write = fs.appendFileSync, out = process.env.BENCH_COUNT;
const n = { modules: 0, spawns: 0, files: new Set() };
mod.registerHooks({ load(url, ctx, next) { if (!url.startsWith('node:')) n.modules++; return next(url, ctx); } });
for (const k of ['readFileSync', 'readFile', 'openSync', 'open']) {
  const f = fs[k]; fs[k] = function (p) { if (typeof p === 'string') n.files.add(p); return f.apply(this, arguments); };
}
const rf = fs.promises.readFile;
fs.promises.readFile = function (p) { if (typeof p === 'string') n.files.add(p); return rf.apply(this, arguments); };
for (const k of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) {
  const f = cp[k]; cp[k] = function () { n.spawns++; return f.apply(this, arguments); };
}
mod.syncBuiltinESMExports();
process.on('exit', () => { try { write(out, JSON.stringify({ argv: process.argv.slice(1, 4),
  modules: n.modules, files: n.files.size, spawns: n.spawns }) + '\\n'); } catch {} });
`,
);
let countSeq = 0;
function countEnv() {
  const file = join(root, `count-${countSeq++}.jsonl`);
  writeFileSync(file, '');
  return { file, env: { ...env, BENCH_COUNT: file, NODE_OPTIONS: `--require=${preload}` } };
}
function readCounts(file) {
  const lines = readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));
  const sum = (k) => lines.reduce((s, l) => s + l[k], 0);
  return {
    nodeProcesses: lines.length,
    modules: sum('modules'),
    files: sum('files'),
    spawns: sum('spawns'),
  };
}

// --- running one command ------------------------------------------------------
const ms = () => Number(process.hrtime.bigint()) / 1e6;
const parseTimes = (text) => {
  // second line of `times` = children: "0m0.123s 0m0.045s"
  const line = text.trim().split('\n').pop() ?? '';
  return [...line.matchAll(/(\d+)m([\d.]+)s/g)].reduce(
    (s, m) => s + (Number(m[1]) * 60 + Number(m[2])) * 1000,
    0,
  );
};
function start(cmd, args, e, stdout = 'ignore') {
  const child = spawn('bash', ['-c', '"$@" 3>&-; s=$?; times >&3; exit $s', '_', cmd, ...args], {
    cwd: proj,
    env: e,
    stdio: ['pipe', stdout, 'ignore', 'pipe'],
  });
  let times = '';
  child.stdio[3].on('data', (d) => (times += d));
  child.stdin.on('error', () => {});
  const done = new Promise((res) =>
    child.on('close', (code) => res({ code, cpu: parseTimes(times) })),
  );
  return { child, done };
}
async function once({ cmd, args, stdin = '', e = env }) {
  const t0 = ms();
  const { child, done } = start(cmd, args, e);
  child.stdin.end(stdin);
  const r = await done;
  return { wall: ms() - t0, ...r };
}
const median = (a) => {
  const s = [...a].sort((x, y) => x - y);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};
const round = (x) => Math.round(x * 10) / 10;
const stats = (walls, cpus) => ({
  runs: walls.length,
  wallMedianMs: round(median(walls)),
  wallMinMs: round(Math.min(...walls)),
  ...(cpus ? { cpuMedianMs: round(median(cpus)), cpuMinMs: round(Math.min(...cpus)) } : {}),
});

const results = {};
const wanted = (name) => ONLY.test(name);
async function bench(name, spec, { runs = RUNS, counts = true, before } = {}) {
  if (!wanted(name)) return;
  process.stderr.write(`bench: ${name}\n`);
  const walls = [];
  const cpus = [];
  const codes = new Set();
  for (let i = 0; i < runs; i++) {
    before?.(i);
    const r = await once(spec);
    walls.push(r.wall);
    cpus.push(r.cpu);
    codes.add(r.code);
  }
  results[name] = { ...stats(walls, cpus), exit: [...codes] };
  if (counts) {
    before?.(runs);
    const c = countEnv();
    await once({ ...spec, e: { ...(spec.e ?? env), ...c.env } });
    results[name].counts = readCounts(c.file);
  }
}
const cli = (...a) => ({ cmd: 'node', args: [CLI, ...a] });

// --- CLI ----------------------------------------------------------------------
await bench('node.empty', { cmd: 'node', args: ['-e', '0'] });
await bench('cli.version', cli('--version'));
await bench('cli.help', cli('--help'));

// --- hooks, exactly as `init` wired them --------------------------------------
const settings = JSON.parse(readFileSync(join(proj, '.claude/settings.json'), 'utf8'));
const base = { session_id: 'bench', transcript_path: join(root, 't.jsonl'), cwd: proj };
writeFileSync(base.transcript_path, '');
const file = join(proj, 'src', 'index.ts');
const events = [
  ['SessionStart', '', { source: 'startup' }],
  ['UserPromptSubmit', '', { prompt: 'where is the incremental graph build triggered?' }],
  ['PreToolUse', 'Bash', { tool_name: 'Bash', tool_input: { command: 'ls src' } }],
  ['PreToolUse', 'Grep', { tool_name: 'Grep', tool_input: { pattern: 'buildAsync' } }],
  [
    'PreToolUse',
    'Edit',
    { tool_name: 'Edit', tool_input: { file_path: file, old_string: 'a', new_string: 'b' } },
  ],
  [
    'PostToolUse',
    'Edit',
    { tool_name: 'Edit', tool_input: { file_path: file }, tool_response: {} },
  ],
  ['Stop', '', { stop_hook_active: false }],
];
env.CLAUDE_PROJECT_DIR = proj;
for (const [event, tool, payload] of events) {
  const stdin = JSON.stringify({ ...base, hook_event_name: event, ...payload });
  const hooks = (settings.hooks[event] ?? [])
    .filter((g) => !g.matcher || new RegExp(`^(?:${g.matcher})$`).test(tool))
    .flatMap((g) => g.hooks)
    .filter((h) => !h.async); // async hooks do not make the user wait
  const name = `hook.${event}${tool ? `.${tool}` : ''}`;
  const specs = hooks.map((h) => ({
    label: h.command
      .match(/helpers\/([\w/.-]+)"?'?\s*([\w-]*)/)
      ?.slice(1)
      .join(' ')
      .replace(/['"]/g, '')
      .trim(),
    cmd: 'bash',
    args: ['-c', h.command],
    stdin,
  }));
  if (!wanted(name)) continue;
  for (const s of specs) await bench(`${name}[${s.label}]`, s);
  // Claude Code runs the hooks of one event in parallel: the event costs the slowest.
  process.stderr.write(`bench: ${name} (event)\n`);
  const walls = [];
  const cpus = [];
  for (let i = 0; i < RUNS; i++) {
    const t0 = ms();
    const rs = await Promise.all(specs.map(once));
    walls.push(ms() - t0);
    cpus.push(rs.reduce((s, r) => s + r.cpu, 0));
  }
  results[name] = { ...stats(walls, cpus), syncHooks: specs.length };
}
delete env.CLAUDE_PROJECT_DIR;

// --- MCP server: start to tools/list, then tool calls -------------------------
const rpc = (id, method, params = {}) =>
  `${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`;
async function mcpSession(e, use) {
  const t0 = ms();
  const { child, done } = start('node', [CLI, 'mcp', 'start'], e, 'pipe');
  let buf = '';
  const waiting = new Map();
  child.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      try {
        const m = JSON.parse(line);
        if (!m.method) waiting.get(m.id)?.(m);
      } catch {
        /* not a protocol line */
      }
    }
  });
  let id = 0;
  const call = (method, params) =>
    new Promise((res, rej) => {
      const mine = ++id;
      const timer = setTimeout(() => rej(new Error(`mcp ${method} timed out`)), 120000);
      waiting.set(mine, (m) => {
        clearTimeout(timer);
        res(m);
      });
      child.stdin.write(rpc(mine, method, params));
    });
  await call('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'bench', version: '1' },
  });
  const list = await call('tools/list');
  const ready = ms() - t0;
  const extra = await use?.(call);
  child.stdin.end();
  const r = await done;
  return { ready, cpu: r.cpu, tools: list.result?.tools?.length, extra };
}
if (wanted('mcp.toolsList')) {
  process.stderr.write('bench: mcp.toolsList\n');
  const runs = [];
  for (let i = 0; i < RUNS; i++) runs.push(await mcpSession(env));
  const c = countEnv();
  await mcpSession(c.env);
  results['mcp.toolsList'] = {
    ...stats(
      runs.map((r) => r.ready),
      runs.map((r) => r.cpu),
    ),
    tools: runs[0].tools,
    counts: readCounts(c.file),
  };
}
if (wanted('mcp.calls')) {
  process.stderr.write('bench: mcp.calls\n');
  const calls = {
    monograph_query: { query: 'incremental build' },
    monograph_brief: { task: 'change how the incremental graph build is triggered' },
    monograph_impact: { name: 'buildAsync' },
    'memory_pattern-search': { query: 'build lock' },
    knowledge_search: { query: 'build lock' },
  };
  await mcpSession(env, async (call) => {
    for (const [name, args] of Object.entries(calls)) {
      const walls = [];
      let isError = false;
      for (let i = 0; i <= RUNS; i++) {
        const t0 = ms();
        const m = await call('tools/call', { name, arguments: args });
        walls.push(ms() - t0);
        isError ||= Boolean(m.error || m.result?.isError);
      }
      results[`mcp.call.${name}`] = { firstMs: round(walls[0]), ...stats(walls.slice(1)), isError };
    }
  });
}

// --- graph and search from the CLI -------------------------------------------
await bench('monograph.build.noChange', cli('monograph', 'build'));
await bench('monograph.build.oneFile', cli('monograph', 'build'), {
  before: (i) => appendFileSync(file, `export const benchTouch${i} = ${i};\n`),
});
await bench('monograph.search', cli('monograph', 'search', '-q', 'incremental build'));
await bench('memory.search', cli('memory', 'search', '-q', 'build lock'));
await bench('knowledge.search', cli('doc', 'search', '-q', 'build lock'));

// --- agent exec up to the moment the provider CLI is started ------------------
if (wanted('agentExec.beforeProvider')) {
  process.stderr.write('bench: agentExec.beforeProvider\n');
  const stamp = join(root, 'fake.t');
  const fake = join(root, 'fake-codex.sh');
  writeFileSync(
    fake,
    `#!/bin/sh\nperl -MTime::HiRes=time -e 'printf "%.3f", time*1000' > '${stamp}'\necho '{}'\n`,
    { mode: 0o755 },
  );
  const spec = {
    ...cli('agent', 'exec', '--runtime', 'codex', '--prompt', 'hi'),
    e: { ...env, CODEX_CLI_BIN: fake },
  };
  const before = [];
  const cpus = [];
  for (let i = 0; i < RUNS; i++) {
    writeFileSync(stamp, '');
    const t0 = Date.now();
    const r = await once(spec);
    const at = Number(readFileSync(stamp, 'utf8'));
    if (at) before.push(at - t0);
    cpus.push(r.cpu);
  }
  const c = countEnv();
  await once({ ...spec, e: { ...spec.e, ...c.env } });
  results['agentExec.beforeProvider'] = before.length
    ? { ...stats(before), wholeRunCpuMedianMs: round(median(cpus)), counts: readCounts(c.file) }
    : { error: 'the fake provider was never started' };
}

if (FULL) {
  const runs = Math.min(RUNS, 3);
  await bench('monograph.build.force', cli('monograph', 'build', '--force'), { runs });
  await bench('doctor', cli('doctor'), { runs });
}

console.log(
  JSON.stringify(
    {
      cli: CLI,
      node: process.version,
      platform: `${process.platform}-${process.arch}`,
      loadavg: loadavg().map(round),
      fixtureProject: proj,
      results,
    },
    null,
    2,
  ),
);
if (!existsSync(proj)) process.exitCode = 1;
