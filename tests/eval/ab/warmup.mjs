// Starts a stdio MCP server the way a client would (initialize, tools/list, one tool call).
// The A/B runner uses it before the first paid turn: it fills the npx cache, builds the
// server's native dependencies and proves a graph call works with the version init pinned.
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { createIsolatedHome } from './env.mjs';
import { checkMcpPin, mcpPin } from './lib.mjs';

/**
 * `ok` needs, when `call` ({name, arguments, expect}) is given, a non-error answer that
 * contains `call.expect`. Never rejects; the server's process group is killed on return.
 * @returns {Promise<{ok:boolean, initMs?:number, tools?:number, callText?:string, error?:string}>}
 */
export async function probeMcpServer({ command, args = [], env, cwd, call, timeoutMs = 600_000 }) {
  const t0 = Date.now();
  const detached = process.platform !== 'win32'; // own group: npx's child dies with it
  const child = spawn(command, args, { cwd, env, detached, stdio: ['pipe', 'pipe', 'pipe'] });
  const waiting = new Map();
  let stderr = '';
  let failure;
  const fail = (why) => {
    failure ??= new Error(`${why}${stderr ? `; stderr: ${stderr.slice(-500)}` : ''}`);
    for (const w of waiting.values()) w.reject(failure);
  };
  child.on('error', (e) => fail(e.message));
  child.on('exit', (code) => fail(`server exited (${code})`));
  child.stdin.on('error', () => {});
  child.stderr.on('data', (d) => {
    stderr = (stderr + d).slice(-2000);
  });
  createInterface({ input: child.stdout }).on('line', (line) => {
    let m;
    try {
      m = JSON.parse(line);
    } catch {
      return;
    }
    waiting.get(m.id)?.resolve(m);
  });
  const timer = setTimeout(() => fail(`timed out after ${timeoutMs} ms`), timeoutMs);
  const send = (m) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...m })}\n`);
  let id = 0;
  const request = async (method, params) => {
    const m = await new Promise((resolve, reject) => {
      if (failure) return reject(failure);
      waiting.set(++id, { resolve, reject });
      send({ id, method, params });
    });
    if (m.error) throw new Error(`${method}: ${m.error.message}`);
    return m.result;
  };
  const out = { ok: false };
  try {
    await request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'mm-ab-warmup', version: '1' },
    });
    out.initMs = Date.now() - t0;
    send({ method: 'notifications/initialized' });
    out.tools = (await request('tools/list', {})).tools.length;
    if (call) {
      const r = await request('tools/call', { name: call.name, arguments: call.arguments });
      out.callText = (r.content ?? []).map((c) => c.text ?? '').join('\n');
      if (r.isError || !out.callText.includes(call.expect))
        throw new Error(`${call.name} did not work: ${out.callText.slice(0, 600)}`);
    }
    out.ok = true;
  } catch (e) {
    out.error = e.message;
  } finally {
    clearTimeout(timer);
    if (child.pid) {
      try {
        process.kill(detached ? -child.pid : child.pid, 'SIGKILL');
      } catch {
        // already gone
      }
    }
  }
  return out;
}

/** git-init a filled workspace, run the arm's setup under `setupEnv` and check the MCP pin. */
export function setUpWorkspace(ws, arm, { cli, setupEnv }) {
  const git = (...a) =>
    execFileSync('git', ['-c', 'user.name=ab', '-c', 'user.email=ab@example.invalid', ...a], {
      cwd: ws,
      env: setupEnv,
      stdio: 'ignore',
    });
  git('init', '-q');
  git('add', '-A');
  git('commit', '-q', '-m', 'baseline');
  for (const step of arm.setup)
    execFileSync(process.execPath, [cli, ...step], {
      cwd: ws,
      env: setupEnv,
      stdio: ['ignore', 'ignore', 'pipe'],
      timeout: 300_000,
    });
  if (!arm.setup.some((s) => s[0] === 'init')) return null;
  const pin = mcpPin(readFileSync(join(ws, '.mcp.json'), 'utf8'));
  const problem = checkMcpPin(pin);
  if (problem) throw new Error(problem);
  return pin;
}

/** Start the configured MCP server twice in its own temp HOME, keeping its npm cache. */
export async function warmUpMcp({ warmHomeRoot, armIds, allArms, cli, parentEnv, keep = false }) {
  const inits = armIds.filter((a) => allArms[a].setup.some((s) => s[0] === 'init'));
  const builds = inits.find((a) => allArms[a].setup.some((s) => s.join(' ') === 'monograph build'));
  const id = builds ?? inits[0];
  if (!id) return null;
  const warmIso = createIsolatedHome(warmHomeRoot, parentEnv);
  const ws = mkdtempSync(join(tmpdir(), 'mm-ab-warmup-'));
  try {
    const symbol = 'abWarmupProbeSymbol';
    mkdirSync(join(ws, 'src'));
    writeFileSync(join(ws, 'src/probe.mjs'), `export function ${symbol}() {\n  return 1;\n}\n`);
    const pin = setUpWorkspace(ws, allArms[id], { cli, setupEnv: warmIso.env });
    const server = JSON.parse(readFileSync(join(ws, '.mcp.json'), 'utf8')).mcpServers.monomind;
    const call = builds && {
      name: 'monograph_query',
      arguments: { query: symbol },
      expect: 'probe.mjs',
    };
    const probe = async () => {
      const r = await probeMcpServer({
        command: server.command,
        args: server.args,
        env: { ...warmIso.env, ...server.env },
        cwd: ws,
        call,
      });
      if (!r.ok) throw new Error(`MCP warm-up failed (monomind ${pin}): ${r.error}`);
      return r;
    };
    const cold = await probe();
    const warm = await probe();
    return {
      arm: id,
      pin,
      tools: warm.tools,
      coldInitMs: cold.initMs,
      warmInitMs: warm.initMs,
      callText: warm.callText?.slice(0, 300) ?? null,
    };
  } finally {
    if (!keep) rmSync(ws, { recursive: true, force: true });
  }
}
