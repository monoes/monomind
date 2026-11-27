// Starts a stdio MCP server the way a client would (initialize, tools/list, one tool call).
// The A/B runner uses it before the first paid turn: it fills the npx cache, builds the
// server's native dependencies and proves a graph call works with the version init pinned.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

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
