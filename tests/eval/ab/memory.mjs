// #900 memory measurement helpers for the A/B runner:
//   1. Save & summarize `.monomind/metrics/second-brain.jsonl` before cleanup
//   2. Per-task memory seeding (`documents` via external seed dir + `doc ingest`,
//      `.monomind/memory/core.md` <= 2 KB, or `CLAUDE.md` for the control)
//   3. Start, pair, warm and stop a per-workspace dashboard (`core.md` needs none)
//   4. Read `context/use.ts` injection use rate from the run's isolated CLAUDE_CONFIG_DIR
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..', '..', '..');
const CORE_MEMORY_LIMIT = 2048;

/** True when a run needs a per-workspace dashboard (`core.md` / `claudemd` / `none` do not). */
export function needsDashboard(arm, task) {
  if (arm?.dashboard === false) return false;
  if (arm?.dashboard === true) return true;
  return arm?.memoryMode === 'documents' && Boolean(task?.memory?.documents?.length);
}

/** True when a run delivers Second Brain documents and therefore requires semantic search. */
export function needsSemanticDelivery(arm, task) {
  return needsDashboard(arm, task) && arm?.env?.MONOMIND_SECOND_BRAIN !== 'off';
}

/** Fatal preflight/runtime refusal when a `mem-on` run cannot deliver semantically. */
export class SemanticDeliveryError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SemanticDeliveryError';
  }
}

/** Exact command that downloads the local embedding models into this checkout. */
export function downloadEmbeddingsCmd(env = process.env) {
  const tier = env?.MONOMIND_EMBEDDING_TIER === 'fast' ? ' --tier fast' : '';
  return `node packages/@monomind/cli/bin/cli.js download-embeddings${tier}`;
}

export function semanticRefusalMessage({ arms = ['mem-on'], reason, cmd }) {
  return (
    `refusing --execute for arm(s) requiring semantic Second Brain delivery (${arms.join(', ')}): ` +
    `${reason}. Download the local embedding model first with:\n  ${cmd}`
  );
}

/**
 * Pure filesystem check (no onnxruntime loaded) for whether the active memory
 * embedding model is cached inside this checkout's own `@huggingface/transformers`
 * package `.cache`. Isolated-HOME runs cannot see `~/.monomind/models`, so only
 * the checkout's own package cache works under `run.mjs`.
 */
export async function checkSemanticModelReady({ root = ROOT, env = process.env } = {}) {
  if (env?.MONOMIND_NO_LOCAL_EMBEDDINGS === '1')
    return { ok: false, reason: 'MONOMIND_NO_LOCAL_EMBEDDINGS=1 disables local embeddings' };
  const embUrl = pathToFileURL(
    join(root, 'packages/@monomind/cli/dist/src/utils/embedding-models.js'),
  ).href;
  const optUrl = pathToFileURL(
    join(root, 'packages/@monomind/cli/dist/src/utils/optional-deps.js'),
  ).href;
  const [{ activeMemoryEmbeddingModel, missingEmbeddingFiles }, { optionalDependencyOwnDir }] =
    await Promise.all([import(embUrl), import(optUrl)]);
  const own = optionalDependencyOwnDir('@huggingface/transformers');
  if (!own)
    return {
      ok: false,
      reason:
        '@huggingface/transformers is not installed at the pinned version in this checkout (run `pnpm install` first)',
    };
  const cacheDir = join(own, '.cache');
  const model = activeMemoryEmbeddingModel(env);
  const missing = missingEmbeddingFiles(model, cacheDir);
  if (missing.length)
    return {
      ok: false,
      reason: `local embedding model ${model.id} is not cached (missing ${missing.join(', ')})`,
    };
  return { ok: true, model: model.id, cacheDir };
}

/** Check whether all arms needing semantic Second Brain delivery can run semantically. */
export async function assertSemanticDeliveryReady({
  armIds,
  allArms,
  tasks,
  parentEnv = process.env,
  root = ROOT,
  checkSemantic,
} = {}) {
  const arms = armIds.filter((id) => tasks.some((t) => needsSemanticDelivery(allArms[id], t)));
  const cmd = downloadEmbeddingsCmd(parentEnv);
  if (!arms.length) return { needed: false, ok: true, arms: [], cmd };
  const disabled = arms.find((id) => allArms[id]?.env?.MONOMIND_NO_LOCAL_EMBEDDINGS === '1');
  if (disabled)
    return {
      needed: true,
      ok: false,
      arms,
      cmd,
      reason: `arm "${disabled}" sets MONOMIND_NO_LOCAL_EMBEDDINGS=1`,
    };
  const res = checkSemantic
    ? await checkSemantic({ root, env: parentEnv, arms })
    : await checkSemanticModelReady({ root, env: parentEnv });
  return { needed: true, arms, cmd, ...res };
}

/** Combine a task's memory documents into plain markdown when `core`/`claudemd` isn't explicit. */
function fallbackText(memory) {
  return (memory?.documents ?? [])
    .map((d) => d.content ?? '')
    .filter(Boolean)
    .join('\n\n');
}

/**
 * Seed a task's memory into `ws` according to `arm.memoryMode`:
 *   - `documents`: writes seed docs to an EXTERNAL temp dir (never inside `ws`, so
 *     grep/glob cannot read them directly from the repo) and runs `doc ingest --scope shared`.
 *   - `core`: writes `.monomind/memory/core.md` (enforcing the 2048-byte UTF-8 cap).
 *   - `claudemd`: appends/writes the facts into `CLAUDE.md` for the control arm.
 *   - `none` / unset: does nothing.
 */
export function seedTaskMemory(ws, task, arm, { cli, env, abDir = HERE } = {}) {
  const mode = arm?.memoryMode ?? 'none';
  const memory = task?.memory;
  if (!memory || mode === 'none') return { mode: 'none', seedDir: null, cleanup: () => {} };

  if (mode === 'core') {
    const text = memory.core ?? fallbackText(memory);
    const bytes = Buffer.byteLength(text, 'utf8');
    if (bytes > CORE_MEMORY_LIMIT)
      throw new Error(`task ${task.id}: core.md exceeds ${CORE_MEMORY_LIMIT} bytes (${bytes})`);
    const dir = join(ws, '.monomind', 'memory');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'core.md'), text, 'utf8');
    return { mode: 'core', seedDir: null, bytes, cleanup: () => {} };
  }

  if (mode === 'claudemd') {
    const text = memory.claudemd ?? memory.core ?? fallbackText(memory);
    const file = join(ws, 'CLAUDE.md');
    const prev = existsSync(file) ? readFileSync(file, 'utf8') : '';
    writeFileSync(file, prev ? `${prev.trimEnd()}\n\n${text}\n` : `${text}\n`, 'utf8');
    return { mode: 'claudemd', seedDir: null, cleanup: () => {} };
  }

  if (mode === 'documents') {
    const docs = memory.documents ?? [];
    if (!docs.length) return { mode: 'documents', seedDir: null, cleanup: () => {} };
    const seedDir = mkdtempSync(join(tmpdir(), `mm-ab-seed-${task.id}-`));
    for (const d of docs) {
      const target = join(seedDir, d.path);
      mkdirSync(dirname(target), { recursive: true });
      const content = d.file ? readFileSync(join(abDir, d.file), 'utf8') : (d.content ?? '');
      writeFileSync(target, content, 'utf8');
    }
    if (arm.secondBrainConfig) {
      mkdirSync(join(ws, '.monomind'), { recursive: true });
      writeFileSync(
        join(ws, '.monomind', 'second-brain.json'),
        JSON.stringify(arm.secondBrainConfig, null, 2),
      );
    }
    execFileSync(process.execPath, [cli, 'doc', 'ingest', seedDir, '--scope', 'shared'], {
      cwd: ws,
      env,
      stdio: ['ignore', 'ignore', 'pipe'],
      timeout: 300_000,
    });
    return {
      mode: 'documents',
      seedDir,
      files: docs.length,
      cleanup: () => rmSync(seedDir, { recursive: true, force: true }),
    };
  }

  throw new Error(`unknown memoryMode "${mode}"`);
}

/**
 * Read and summarize `<ws>/.monomind/metrics/second-brain.jsonl` before
 * `removeHarnessFiles` deletes `.monomind`. Returns null if absent or empty.
 */
export function readSecondBrainTelemetry(ws) {
  const file = join(ws, '.monomind', 'metrics', 'second-brain.jsonl');
  if (!existsSync(file)) return null;
  const events = [];
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      events.push(JSON.parse(line));
    } catch {
      /* ignore truncated/non-JSON line */
    }
  }
  if (!events.length) return null;
  const arms = {};
  const skipReasons = {};
  let injectedCount = 0;
  let heldCount = 0;
  let tokens = 0;
  let heldTokens = 0;
  for (const e of events) {
    const a = e.arm ?? 'unknown';
    arms[a] = (arms[a] ?? 0) + 1;
    if (e.injected) injectedCount += 1;
    if (e.arm === 'off' && (e.heldTokens ?? 0) > 0) heldCount += 1;
    tokens += Number(e.tokens) || 0;
    heldTokens += Number(e.heldTokens) || 0;
    if (e.skip_reason) skipReasons[e.skip_reason] = (skipReasons[e.skip_reason] ?? 0) + 1;
  }
  return {
    prompts: events.length,
    injectedCount,
    heldCount,
    tokens,
    heldTokens,
    arms,
    skipReasons,
    events: events.map((e) => ({
      ts: e.ts ?? null,
      arm: e.arm ?? null,
      injected: Boolean(e.injected),
      tokens: Number(e.tokens) || 0,
      ...(e.heldTokens ? { heldTokens: Number(e.heldTokens) } : {}),
      hits: Number(e.hits) || 0,
      method: e.method ?? null,
      corpus: e.corpus ?? null,
      ...(e.gate ? { gate: e.gate } : {}),
      ...(e.topScore !== undefined ? { topScore: e.topScore } : {}),
      ...(e.skip_reason ? { skip_reason: e.skip_reason } : {}),
    })),
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Start a fresh ephemeral dashboard (`server.mjs 0`) for `ws`, pair
 * `.monomind/control.json` + `.monomind/dashboard-token`, warm its
 * `/api/knowledge/search` endpoint, and return `{ port, pid, url, warmMethod, stop }`.
 */
export async function startWorkspaceDashboard(
  ws,
  {
    root = ROOT,
    env = process.env,
    warmQuery = 'warmup probe',
    timeoutMs = 30_000,
    requireSemantic = false,
    armName = 'mem-on',
  } = {},
) {
  const serverEntry = join(root, 'packages/@monomind/cli/dist/src/ui/server.mjs');
  if (!existsSync(serverEntry))
    throw new Error(`${serverEntry} is missing; run \`pnpm run build\` first`);

  const metaDir = mkdtempSync(join(tmpdir(), 'mm-ab-dash-meta-'));
  const boundFile = join(metaDir, 'bound.json');
  const detached = process.platform !== 'win32';
  let stderr = '';
  let exitCode = null;

  const child = spawn(process.execPath, [serverEntry, '0'], {
    cwd: ws,
    detached,
    env: {
      ...env,
      CLAUDE_PROJECT_DIR: ws,
      MONOMIND_CONTROL_PRIMARY: '1',
      MONOMIND_BOUND_REPORT: boundFile,
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  child.stderr.on('data', (d) => {
    stderr = (stderr + d).slice(-2000);
  });
  child.on('exit', (code) => {
    exitCode = code;
  });

  const stop = async () => {
    if (child.pid && exitCode === null) {
      const target = detached ? -child.pid : child.pid;
      try {
        process.kill(target, 'SIGTERM');
      } catch {
        /* already gone */
      }
      const deadline = Date.now() + 2500;
      while (exitCode === null && Date.now() < deadline) await sleep(50);
      if (exitCode === null) {
        try {
          process.kill(target, 'SIGKILL');
        } catch {
          /* already gone */
        }
        await sleep(50);
      }
    }
    rmSync(metaDir, { recursive: true, force: true });
  };

  try {
    const tokenFile = join(ws, '.monomind', 'dashboard-token');
    const deadline = Date.now() + timeoutMs;
    let bound = null;
    let token = '';
    while (Date.now() < deadline) {
      if (exitCode !== null)
        throw new Error(`dashboard exited early (${exitCode}): ${stderr.slice(-400)}`);
      if (!bound && existsSync(boundFile)) {
        try {
          bound = JSON.parse(readFileSync(boundFile, 'utf8'));
        } catch {
          /* mid-write */
        }
      }
      if (bound?.port && existsSync(tokenFile)) {
        token = readFileSync(tokenFile, 'utf8').trim();
        if (token) break;
      }
      await sleep(50);
    }
    if (!bound?.port || !token)
      throw new Error(`dashboard did not bind/pair within ${timeoutMs}ms: ${stderr.slice(-400)}`);

    const url = `http://127.0.0.1:${bound.port}`;
    writeFileSync(
      join(ws, '.monomind', 'control.json'),
      JSON.stringify({ url, port: bound.port, pid: bound.pid ?? child.pid }),
    );

    // Warm the knowledge bridge and verify pairing on the live search endpoint.
    let warmMethod = null;
    let fallbackReason = null;
    let lastStatus = null;
    while (Date.now() < deadline) {
      if (exitCode !== null)
        throw new Error(`dashboard exited during warmup (${exitCode}): ${stderr.slice(-400)}`);
      try {
        const res = await fetch(`${url}/api/knowledge/search`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-monomind-token': token,
          },
          body: JSON.stringify({
            query: warmQuery,
            namespace: 'knowledge:shared',
            limit: 1,
          }),
          signal: AbortSignal.timeout(10_000),
        });
        lastStatus = res.status;
        if (res.ok) {
          const data = await res.json();
          warmMethod = data.method ?? 'ok';
          fallbackReason = data.fallbackReason ?? null;
          break;
        }
      } catch {
        /* still warming */
      }
      await sleep(100);
    }
    if (!warmMethod)
      throw new Error(
        `dashboard warmup did not answer 200 within ${timeoutMs}ms (lastStatus=${lastStatus})`,
      );
    if (requireSemantic && warmMethod !== 'semantic') {
      throw new SemanticDeliveryError(
        semanticRefusalMessage({
          arms: [armName],
          reason: `dashboard warmed in "${warmMethod}" mode instead of "semantic"${fallbackReason ? ` (${fallbackReason})` : ''}`,
          cmd: downloadEmbeddingsCmd(env),
        }),
      );
    }

    return { port: bound.port, pid: child.pid, url, warmMethod, fallbackReason, stop };
  } catch (err) {
    await stop();
    throw err;
  }
}

let useModPromise = null;
async function loadUseModule(root = ROOT) {
  if (!useModPromise) {
    const useDist = join(root, 'packages/@monomind/cli/dist/src/context/use.js');
    useModPromise = import(pathToFileURL(useDist).href);
  }
  return useModPromise;
}

/**
 * Run `packages/@monomind/cli/src/context/use.ts` (`injectionUse`) against `ws`
 * using `claudeConfigDir` before either directory is deleted. Restores
 * `process.env.CLAUDE_CONFIG_DIR` in finally.
 */
export async function readInjectionUse(ws, claudeConfigDir, root = ROOT) {
  const { injectionUse } = await loadUseModule(root);
  const prev = process.env.CLAUDE_CONFIG_DIR;
  try {
    if (claudeConfigDir) process.env.CLAUDE_CONFIG_DIR = claudeConfigDir;
    const raw = injectionUse(ws);
    const injected = raw.items.reduce((s, x) => s + x.injected, 0);
    const used = raw.items.reduce((s, x) => s + x.used, 0);
    return {
      sessions: raw.sessions,
      items: raw.items,
      injected,
      used,
      useRate: injected ? used / injected : null,
    };
  } finally {
    if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = prev;
  }
}
