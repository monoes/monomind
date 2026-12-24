#!/usr/bin/env node
/**
 * Benchmark for issue #929 ("Done when"):
 * Compares time-to-first-token (TTFT) and total latency across N runs for:
 *   1. Raw HTTP streaming API call
 *   2. Cold `monomind agent exec --runtime vercel`
 *   3. Persistent `monomind agent serve` (optional — skipped if unavailable)
 *
 * By default runs against a local mock OpenAI-compatible HTTP server started
 * in-process (no API key needed, zero cost). Pass `--live` to benchmark a real
 * endpoint using API keys from the environment (keys are never accepted in argv).
 */

import { spawn as nodeSpawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import {
  formatReport,
  parseArgs,
  percentile,
  sleep,
  startMockServer,
  summarizeSamples,
  usageText,
} from './bench-direct-api-lib.mjs';

export { formatReport, parseArgs, percentile, startMockServer, summarizeSamples };

const LOCAL_MOCK_HEADER = 'mock-local-no-cost';

/** Measure raw streaming HTTP API calls (TTFT + total) over N runs. */
export async function measureRawApi(cfg, deps = {}) {
  const fetchImpl = deps.fetch ?? fetch;
  const isAnthropic = cfg.vendor === 'anthropic';
  const base = cfg.baseUrl.replace(/\/+$/, '');
  const url = isAnthropic
    ? `${base.endsWith('/v1') ? base : `${base}/v1`}/messages`
    : `${base}/chat/completions`;

  const samples = [];
  for (let i = 0; i < cfg.runs; i++) {
    const headers = { 'content-type': 'application/json' };
    if (isAnthropic) {
      headers['x-api-key'] = cfg.credential;
      headers['anthropic-version'] = '2023-06-01';
    } else if (cfg.credential) {
      headers.authorization = `Bearer ${cfg.credential}`;
    }

    const body = isAnthropic
      ? {
          model: cfg.model,
          max_tokens: 64,
          stream: true,
          messages: [{ role: 'user', content: cfg.prompt }],
        }
      : {
          model: cfg.model,
          stream: true,
          messages: [{ role: 'user', content: cfg.prompt }],
        };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), cfg.timeoutMs);
    const t0 = performance.now();
    let ttftMs;
    try {
      const res = await fetchImpl(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!res.ok) {
        const text = await res.text();
        throw new Error(`raw API HTTP ${res.status}: ${text.slice(0, 200)}`);
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let nl;
        while ((nl = buf.indexOf('\n')) !== -1) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line.startsWith('data:')) continue;
          const data = line.slice(5).trim();
          if (!data || data === '[DONE]') continue;
          try {
            const ev = JSON.parse(data);
            const hasDelta = isAnthropic
              ? ev.type === 'content_block_delta' && Boolean(ev.delta?.text)
              : Boolean(ev.choices?.[0]?.delta?.content);
            if (hasDelta && ttftMs === undefined) {
              ttftMs = performance.now() - t0;
            }
          } catch {
            // ignore malformed SSE chunk
          }
        }
      }
      const totalMs = performance.now() - t0;
      samples.push({ ttftMs: ttftMs ?? totalMs, totalMs });
    } finally {
      clearTimeout(timer);
    }
  }

  return { status: 'ok', samples, summary: summarizeSamples(samples) };
}

function buildExecArgs(cfg) {
  const args = ['--runtime', 'vercel', '--vendor', cfg.vendor, '--model', cfg.model];
  if (cfg.baseUrl) args.push('--base-url', cfg.baseUrl);
  if (cfg.apiKeyEnv) args.push('--api-key-env', cfg.apiKeyEnv);
  if (cfg.workCwd) args.push('--cwd', cfg.workCwd);
  return args;
}

/** Measure cold `monomind agent exec --runtime vercel` subprocesses over N runs. */
export async function measureColdExec(cfg, deps = {}) {
  const spawnImpl = deps.spawn ?? nodeSpawn;
  const samples = [];
  const baseArgs = ['agent', 'exec', ...buildExecArgs(cfg), '--prompt', cfg.prompt];

  for (let i = 0; i < cfg.runs; i++) {
    const sample = await new Promise((resolveRun, rejectRun) => {
      const t0 = performance.now();
      let ttftMs;
      let stdoutBuf = '';
      let stderrBuf = '';
      let lastError;

      const child = spawnImpl(process.execPath, [cfg.cliPath, ...baseArgs], {
        cwd: cfg.workCwd,
        env: cfg.env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const timer = setTimeout(() => {
        child.kill('SIGTERM');
        rejectRun(new Error(`agent exec timed out after ${cfg.timeoutMs}ms`));
      }, cfg.timeoutMs);

      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (d) => {
        stderrBuf += d;
      });
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        stdoutBuf += chunk;
        let nl;
        while ((nl = stdoutBuf.indexOf('\n')) !== -1) {
          const line = stdoutBuf.slice(0, nl).trim();
          stdoutBuf = stdoutBuf.slice(nl + 1);
          if (!line) continue;
          try {
            const ev = JSON.parse(line);
            if (ev.type === 'assistant' && ev.text && ttftMs === undefined) {
              ttftMs = performance.now() - t0;
            } else if (ev.type === 'error') {
              lastError = ev.message ?? ev.code ?? 'error';
            }
          } catch {
            // ignore non-JSON lines
          }
        }
      });

      child.once('error', (err) => {
        clearTimeout(timer);
        rejectRun(err);
      });
      child.once('exit', (code) => {
        clearTimeout(timer);
        const totalMs = performance.now() - t0;
        if (code !== 0) {
          rejectRun(
            new Error(
              `agent exec exited with code ${code}: ${lastError ?? (stderrBuf.trim() || 'unknown error')}`,
            ),
          );
          return;
        }
        resolveRun({ ttftMs: ttftMs ?? totalMs, totalMs });
      });
    });
    samples.push(sample);
  }

  return { status: 'ok', samples, summary: summarizeSamples(samples) };
}

/**
 * Measure persistent `monomind agent serve` over N sequential turns on one process.
 * Skips cleanly with a clear message if `agent serve` is unavailable or unsupported.
 */
export async function measurePersistentServe(cfg, deps = {}) {
  const spawnImpl = deps.spawn ?? nodeSpawn;
  const child = spawnImpl(process.execPath, [cfg.cliPath, 'agent', 'serve'], {
    cwd: cfg.workCwd,
    env: cfg.env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let stderrBuf = '';
  let exited = false;
  let exitCode = null;
  let stdoutBuf = '';
  const listeners = new Set();

  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (d) => {
    stderrBuf += d;
  });
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    stdoutBuf += chunk;
    let nl;
    while ((nl = stdoutBuf.indexOf('\n')) !== -1) {
      const line = stdoutBuf.slice(0, nl).trim();
      stdoutBuf = stdoutBuf.slice(nl + 1);
      if (!line) continue;
      try {
        const frame = JSON.parse(line);
        for (const fn of listeners) fn(frame);
      } catch {
        // ignore non-JSON lines
      }
    }
  });

  const exitPromise = new Promise((resolveExit) => {
    child.once('error', (err) => {
      exited = true;
      stderrBuf += err.message;
      resolveExit(null);
    });
    child.once('exit', (code) => {
      exited = true;
      exitCode = code;
      resolveExit(code);
    });
  });

  const waitForReady = () =>
    new Promise((resolveReady) => {
      const timer = setTimeout(
        () => {
          listeners.delete(onFrame);
          resolveReady({ ok: false, reason: 'timed out waiting for agent serve ready frame' });
        },
        Math.min(cfg.timeoutMs, 10_000),
      );
      const onFrame = (frame) => {
        if (frame.type === 'ready') {
          clearTimeout(timer);
          listeners.delete(onFrame);
          resolveReady({ ok: true });
        }
      };
      listeners.add(onFrame);
      void exitPromise.then(() => {
        clearTimeout(timer);
        listeners.delete(onFrame);
        const detail = stderrBuf.trim().split('\n')[0] || `exit code ${exitCode}`;
        resolveReady({ ok: false, reason: `monomind agent serve unavailable (${detail})` });
      });
    });

  const cleanup = async () => {
    try {
      child.stdin.end();
    } catch {
      // ignore
    }
    if (!exited) {
      await Promise.race([exitPromise, sleep(2000)]);
      if (!exited) child.kill('SIGTERM');
    }
  };

  const ready = await waitForReady();
  if (!ready.ok) {
    await cleanup();
    return { status: 'skipped', reason: ready.reason };
  }

  const runTurn = (turnId) =>
    new Promise((resolveTurn, rejectTurn) => {
      const t0 = performance.now();
      let ttftMs;
      let turnError;
      const timer = setTimeout(() => {
        listeners.delete(onFrame);
        rejectTurn(new Error(`agent serve turn ${turnId} timed out after ${cfg.timeoutMs}ms`));
      }, cfg.timeoutMs);

      const onFrame = (frame) => {
        if (frame.turn !== turnId) return;
        if (frame.type === 'assistant' && frame.text && ttftMs === undefined) {
          ttftMs = performance.now() - t0;
        } else if (frame.type === 'error') {
          turnError = { code: frame.code, message: frame.message };
        } else if (frame.type === 'done') {
          clearTimeout(timer);
          listeners.delete(onFrame);
          const totalMs = performance.now() - t0;
          resolveTurn({
            exitCode: frame.exit_code ?? 0,
            error: turnError,
            ttftMs: ttftMs ?? totalMs,
            totalMs,
          });
        }
      };
      listeners.add(onFrame);

      const turnFrame = {
        type: 'turn',
        turn: turnId,
        args: buildExecArgs(cfg),
        prompt: cfg.prompt,
        ...(cfg.turnEnv ? { env: cfg.turnEnv } : {}),
      };
      child.stdin.write(`${JSON.stringify(turnFrame)}\n`);
    });

  try {
    const samples = [];
    const totalTurns = (cfg.warmup ?? 0) + cfg.runs;
    for (let i = 0; i < totalTurns; i++) {
      const isWarmup = i < (cfg.warmup ?? 0);
      const res = await runTurn(isWarmup ? `warmup-${i}` : `run-${i - (cfg.warmup ?? 0)}`);
      if (res.exitCode !== 0) {
        if (res.error?.code === 'bad-request' || res.error?.code === 'unsupported') {
          return {
            status: 'skipped',
            reason: `monomind agent serve rejected turn (${res.error.message ?? res.error.code})`,
          };
        }
        throw new Error(
          `agent serve turn failed (exit ${res.exitCode}): ${res.error?.message ?? 'unknown error'}`,
        );
      }
      if (!isWarmup) {
        samples.push({ ttftMs: res.ttftMs, totalMs: res.totalMs });
      }
    }
    return { status: 'ok', samples, summary: summarizeSamples(samples) };
  } finally {
    await cleanup();
  }
}

function createIsolatedEnv(workDir, apiKeyEnv, credential) {
  return {
    PATH: process.env.PATH ?? '',
    NODE_ENV: process.env.NODE_ENV ?? 'production',
    HOME: workDir,
    XDG_DATA_HOME: join(workDir, 'data'),
    XDG_STATE_HOME: join(workDir, 'state'),
    XDG_CONFIG_HOME: join(workDir, 'config'),
    XDG_CACHE_HOME: join(workDir, 'cache'),
    XDG_RUNTIME_DIR: join(workDir, 'runtime'),
    MONOMIND_MESH_AUTOJOIN: '0',
    ...(apiKeyEnv && credential ? { [apiKeyEnv]: credential } : {}),
  };
}

export async function runBenchmark(cfg) {
  let mockServer;
  let baseUrl = cfg.baseUrl;
  let credential;

  if (cfg.live) {
    credential = process.env[cfg.apiKeyEnv]?.trim();
    if (!credential) {
      throw new Error(`--live requires ${cfg.apiKeyEnv} to be set in the environment`);
    }
  } else {
    mockServer = await startMockServer({
      firstTokenDelayMs: cfg.firstTokenDelayMs,
      tokenDelayMs: cfg.tokenDelayMs,
      chunks: cfg.chunks,
    });
    baseUrl = mockServer.baseUrl;
    credential = LOCAL_MOCK_HEADER;
  }

  // Throwaway directory in OS temp so neither repo nor real $HOME is touched.
  const workCwd = mkdtempSync(join(tmpdir(), 'mm-bench-929-'));
  const env = createIsolatedEnv(workCwd, cfg.apiKeyEnv, credential);
  const turnEnv = cfg.apiKeyEnv && credential ? { [cfg.apiKeyEnv]: credential } : undefined;

  const legCfg = {
    cliPath: cfg.cliPath,
    runs: cfg.runs,
    warmup: cfg.warmup,
    vendor: cfg.vendor,
    baseUrl,
    model: cfg.model,
    prompt: cfg.prompt,
    apiKeyEnv: cfg.apiKeyEnv,
    credential,
    workCwd,
    env,
    turnEnv,
    timeoutMs: cfg.timeoutMs,
  };

  try {
    const raw = await measureRawApi(legCfg);
    const coldExec = await measureColdExec(legCfg);
    const persistentServe = await measurePersistentServe(legCfg);
    return {
      mode: cfg.live ? 'live' : 'mock',
      vendor: cfg.vendor,
      model: cfg.model,
      runs: cfg.runs,
      warmup: cfg.warmup,
      legs: { raw, coldExec, persistentServe },
    };
  } finally {
    if (mockServer) await mockServer.close();
  }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  try {
    const cfg = parseArgs(process.argv.slice(2));
    if (cfg.help) {
      console.log(usageText());
      process.exit(0);
    }
    const report = await runBenchmark(cfg);
    if (cfg.json) console.log(JSON.stringify(report, null, 2));
    else console.log(formatReport(report));
  } catch (err) {
    console.error(`bench-direct-api: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
