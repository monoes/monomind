// packages/@monomind/cli/src/orgrt/agent-models.ts
/**
 * #369: each runtime's real model list, for `monomind agent models`
 * (capability `agent-models`). Callers used to keep hand-written lists that
 * went stale; every source here is what the runtime itself offers, and none
 * sends a prompt:
 *  - claude: the Agent SDK's `query().supportedModels()` — what Claude Code's
 *    `/model` picker shows for this account.
 *  - codex: `codex debug models`, only entries with `visibility: "list"`.
 *  - antigravity: `agy models` (`<id>\t<label>` lines).
 *  - opencode: `opencode models` (`<provider>/<model>` lines).
 *  - dsh: no listing command (its picker is the web Models page), so the
 *    runner's own curated list (dsh-runner-models.ts DSH_MODELS, incl. the
 *    free OpenRouter/NVIDIA routes) with `curated: true`.
 * Every other runtime has no listing command: `supported: false`, `[]`.
 */

import { spawn } from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';
import {
  catalogIds,
  claudeAliasId,
  type ModelRuntime,
  outdatedModelHint,
  parseModelId,
} from '../latest-models.js';
import { withoutBlockedModels } from '../shared/model-guard.js';
import { claudeSettingsEnv, isFirstPartyClaude } from './claude-endpoint.js';
import {
  type ClaudeCodeInfo,
  claudeCodeInfo,
  defaultClaudeProbe,
  loadClaudeSdk,
} from './claude-sdk.js';
import { DSH_MODELS } from './dsh-runner-models.js';
import { roleContextMarker } from './org-signature.js';
import { locateBinary, resolveBinary, runnerSpec } from './runner-registry.js';
import { versionFromInstall } from './version-probe.js';

export interface AgentModel {
  /** What to pass as the runtime's model option. */
  id: string;
  /** The concrete model an alias (`default`, `opus`) resolves to today. */
  resolved_id?: string;
  /** On the canonical entry: every id that resolves to this same model,
   *  this entry's own `id` first (claude `default` and `opus`). Omitted when
   *  only one id does. */
  aliases?: string[];
  /** On a duplicate: the canonical entry's `id` (the first entry for the
   *  same resolved model). A caller that tests every model skips these; a
   *  lookup by id still finds them. */
  alias_of?: string;
  label: string;
  description?: string;
  /** The runtime's own default choice. */
  default?: boolean;
  effort_levels?: string[];
}

export interface FilteredModel {
  id: string;
  /** The full model id, when `id` is an alias. */
  resolved_id?: string;
  label: string;
  reason: 'blocked' | 'superseded';
  replaced_by?: string;
}

export interface ModelsResult {
  v: 1;
  runtime: string;
  /** false: this runtime has no model-listing command (`models` is `[]`). */
  supported: boolean;
  /** true: a static list monomind ships for a runtime with no listing
   *  command (dsh), not one the runtime printed. */
  curated?: boolean;
  claude_code?: ClaudeCodeInfo;
  models: AgentModel[];
  /** Models dropped by policy (`blocked`) or version superseding (`superseded`). Omitted when empty. */
  filtered?: FilteredModel[];
  reason?: string;
  error?: { code: 'unknown-runtime' | 'missing-binary' | 'list-failed'; message: string };
}

const LISTABLE = new Set(['claude', 'codex', 'antigravity', 'opencode', 'kilo']);

// ─── parsers (pure) ──────────────────────────────────────────────────────────

interface SdkModelInfo {
  value?: string;
  resolvedModel?: string;
  displayName?: string;
  description?: string;
  supportedEffortLevels?: string[];
}

export function parseClaudeModels(list: SdkModelInfo[]): AgentModel[] {
  const models = list
    .filter((m) => typeof m.value === 'string' && m.value)
    .map((m) => ({
      id: m.value as string,
      ...(m.resolvedModel && m.resolvedModel !== m.value ? { resolved_id: m.resolvedModel } : {}),
      label: m.displayName || (m.value as string),
      ...(m.description ? { description: m.description } : {}),
      ...(m.value === 'default' ? { default: true } : {}),
      ...(m.supportedEffortLevels?.length ? { effort_levels: m.supportedEffortLevels } : {}),
    }));
  return markAliases(models);
}

/**
 * Marks aliases of the same concrete model (claude `default` and `opus` both
 * → claude-opus-5-5), which would otherwise be tested and billed twice.
 * Every entry is kept, so a lookup by id (`opus`) still works: the first
 * entry per resolved model is canonical and lists every id in `aliases`; each
 * later one gets `alias_of: <canonical id>`.
 */
export function markAliases(models: AgentModel[]): AgentModel[] {
  const canonical = new Map<string, AgentModel>();
  return models.map((m) => {
    const key = m.resolved_id ?? m.id;
    const first = canonical.get(key);
    if (!first) {
      const kept = { ...m };
      canonical.set(key, kept);
      return kept;
    }
    first.aliases = [...(first.aliases ?? [first.id]), m.id];
    return { ...m, alias_of: first.id };
  });
}

function partitionCurrentModels(models: readonly AgentModel[]): {
  models: AgentModel[];
  superseded: FilteredModel[];
} {
  const also = catalogIds(models);
  const superseded: FilteredModel[] = [];
  const kept = models.flatMap(({ aliases, alias_of, ...m }) => {
    const replacedBy = parseModelId(m.id) ? outdatedModelHint(m.id, { also }) : undefined;
    if (replacedBy) {
      superseded.push({
        id: m.id,
        label: m.label,
        reason: 'superseded',
        replaced_by: replacedBy,
      });
      return [];
    }
    const newer = m.resolved_id && outdatedModelHint(m.resolved_id, { also });
    return [newer ? { ...m, resolved_id: newer } : m];
  });
  return { models: markAliases(kept), superseded };
}

/** #857: drops superseded ids, so no picker can offer one. An alias (`haiku`)
 *  that still resolves to one stays and resolves to the newest, which is what a
 *  turn on it runs (claude-alias-env.ts). */
export function currentModels(models: readonly AgentModel[]): AgentModel[] {
  return partitionCurrentModels(models).models;
}

export function parseCodexModels(stdout: string): AgentModel[] {
  const json = JSON.parse(stdout) as {
    models?: Array<{
      slug?: string;
      display_name?: string;
      description?: string;
      visibility?: string;
      supported_reasoning_levels?: Array<{ effort?: string }>;
    }>;
  };
  return (json.models ?? [])
    .filter((m) => m.visibility === 'list' && m.slug)
    .map((m) => {
      const efforts = (m.supported_reasoning_levels ?? [])
        .map((l) => l.effort)
        .filter((e): e is string => !!e);
      return {
        id: m.slug as string,
        label: m.display_name || (m.slug as string),
        ...(m.description ? { description: m.description } : {}),
        ...(efforts.length ? { effort_levels: efforts } : {}),
      };
    });
}

export function parseAgyModels(stdout: string): AgentModel[] {
  const out: AgentModel[] = [];
  for (const line of stdout.split('\n')) {
    const [id, label] = line.split('\t');
    if (!id?.trim() || label === undefined) continue; // e.g. "Fetching available models..."
    out.push({ id: id.trim(), label: label.trim() || id.trim() });
  }
  return out;
}

export function parseOpencodeModels(stdout: string): AgentModel[] {
  return stdout
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => /^[\w.-]+\/\S+$/.test(l))
    .map((id) => ({ id, label: id }));
}

// ─── runners ─────────────────────────────────────────────────────────────────

export type CliRunner = (bin: string, args: string[], timeoutMs: number) => Promise<string>;
export type ClaudeLister = (timeoutMs: number) => Promise<SdkModelInfo[]>;

const runCli: CliRunner = (bin, args, timeoutMs) =>
  new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`${bin} ${args.join(' ')} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    child.stdout.on('data', (d) => {
      if (out.length < 4 * 1024 * 1024) out += d;
    });
    child.stderr.on('data', (d) => {
      if (err.length < 4096) err += d;
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(out);
      else
        reject(new Error(`${bin} ${args.join(' ')} exited ${code}: ${err.trim().slice(0, 300)}`));
    });
  });

/** The SDK spawns Claude Code and answers from its init handshake — no
 *  prompt is ever sent (the prompt iterable never yields). */
const listClaudeViaSdk = async (
  timeoutMs: number,
  env: NodeJS.ProcessEnv = process.env,
  allowUserInstall = false,
): Promise<{ models: SdkModelInfo[]; claude_code?: ClaudeCodeInfo }> => {
  // Installed on first use (#428); a failure lands in listRuntimeModels' catch.
  // #950: opt-in only (host `monomind agent models` CLI); never inside any role/agent context.
  const userInstall = allowUserInstall && !roleContextMarker(env);
  const { query, claude_code } = await loadClaudeSdk(defaultClaudeProbe(env), {
    allowUserInstall: userInstall,
  });
  const abortController = new AbortController();
  async function* never(): AsyncGenerator<never> {
    await new Promise<void>((resolve) =>
      abortController.signal.addEventListener('abort', () => resolve()),
    );
  }
  const q = query({ prompt: never(), options: { settingSources: [], abortController } });
  let timer: NodeJS.Timeout | undefined;
  try {
    const models = (await Promise.race([
      q.supportedModels(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`claude model list timed out after ${timeoutMs}ms`)),
          timeoutMs,
        );
      }),
    ])) as SdkModelInfo[];
    return { models, claude_code };
  } finally {
    clearTimeout(timer);
    await q.interrupt().catch(() => {});
    abortController.abort();
  }
};

type ListOpts = {
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  runCli?: CliRunner;
  listClaude?: ClaudeLister;
  includeSuperseded?: boolean;
  /** Opt in to host-side user-installed Claude Code discovery (#950). Ignored
   *  when any role/agent context marker is set; defaults to false so org daemons
   *  never execute a role-writable binary under $HOME. */
  allowUserInstall?: boolean;
};

/** A runtime's model list, minus the models that are never assigned or routed
 *  (Claude Fable, GPT Astra) and the superseded ones (unless `includeSuperseded`
 *  is set), so no caller is ever offered a blocked one as a choice. Dropped
 *  entries are recorded in `filtered`. A Claude Code pointed at another
 *  endpoint lists that endpoint's ids, which are not ours to judge. */
export async function listRuntimeModels(
  runtime: string,
  opts: ListOpts = {},
): Promise<ModelsResult> {
  const result = await listAllRuntimeModels(runtime, opts);
  const allowed = withoutBlockedModels(result.models);
  const allowedSet = new Set(allowed);
  const filtered: FilteredModel[] = [];
  for (const m of result.models) {
    if (!allowedSet.has(m)) {
      // Older SDK lists name an alias without the model behind it.
      const full = m.resolved_id ?? (runtime === 'claude' ? claudeAliasId(m.id) : undefined);
      filtered.push({
        id: m.id,
        ...(full ? { resolved_id: full } : {}),
        label: m.label,
        reason: 'blocked',
      });
    }
  }
  const env = opts.env ?? process.env;
  const thirdParty =
    runtime === 'claude' &&
    !isFirstPartyClaude({ ...env, ...claudeSettingsEnv([], process.cwd(), env) });
  let models: AgentModel[];
  if (thirdParty || opts.includeSuperseded) {
    models = allowed;
  } else {
    const partitioned = partitionCurrentModels(allowed);
    models = partitioned.models;
    filtered.push(...partitioned.superseded);
  }
  return { ...result, models, ...(filtered.length ? { filtered } : {}) };
}

/** The ids `runtime`'s model list names, for latest-models.ts
 *  refreshLatestModels (its `list`): each entry's id and resolved id.
 *  Runs with `allowUserInstall: false` (default) so org daemons never trust
 *  role-writable `$HOME` binaries. */
export async function runtimeModelIds(runtime: string, timeoutMs = 8000): Promise<string[]> {
  return catalogIds((await listRuntimeModels(runtime, { timeoutMs })).models);
}

/** Fast, side-effect-free version/fingerprint of an installed runtime binary
 *  for `latest-models.json` upgrade invalidation (#950). Never spawns
 *  untrusted binaries: Claude honors the trust rules (defaulting to strict
 *  `allowUserInstall: false` for org daemons), and other runtimes read install
 *  metadata or fall back to `(size, mtime)` on the resolved binary. */
export async function runtimeBinaryVersion(
  runtime: ModelRuntime,
  env: NodeJS.ProcessEnv = process.env,
  opts: { allowUserInstall?: boolean } = {},
): Promise<string | undefined> {
  if (runtime === 'claude') {
    const allowUserInstall = Boolean(opts.allowUserInstall) && !roleContextMarker(env);
    return (await claudeCodeInfo(env, { allowUserInstall })).version;
  }
  const spec = runnerSpec(runtime);
  if (!spec) return undefined;
  const bin = resolveBinary(spec, env);
  const binPath = bin ? locateBinary(bin, env) : null;
  if (!binPath) return undefined;
  const fromInstall = versionFromInstall(binPath, env);
  if (fromInstall?.version) return fromInstall.version;
  try {
    const real = realpathSync(binPath);
    const st = statSync(real);
    return `bin:${st.size}:${Math.trunc(st.mtimeMs)}`;
  } catch {
    return undefined;
  }
}

async function listAllRuntimeModels(runtime: string, opts: ListOpts): Promise<ModelsResult> {
  const env = opts.env ?? process.env;
  const timeoutMs = opts.timeoutMs ?? 30_000;
  const base = { v: 1 as const, runtime };
  const spec = runnerSpec(runtime);
  if (!spec) {
    return {
      ...base,
      supported: false,
      models: [],
      error: { code: 'unknown-runtime', message: `unknown runtime "${runtime}" (see agent scan)` },
    };
  }
  if (runtime === 'dsh') {
    return { ...base, supported: true, curated: true, models: DSH_MODELS.map((m) => ({ ...m })) };
  }
  if (!LISTABLE.has(runtime))
    return {
      ...base,
      supported: false,
      models: [],
      ...(spec.executionUnsupportedReason ? { reason: spec.executionUnsupportedReason } : {}),
    };

  try {
    if (runtime === 'claude') {
      const allowUserInstall = Boolean(opts.allowUserInstall) && !roleContextMarker(env);
      if (opts.listClaude) {
        const list = await opts.listClaude(timeoutMs);
        return {
          ...base,
          supported: true,
          models: parseClaudeModels(list),
          claude_code: await claudeCodeInfo(env, { allowUserInstall }),
        };
      }
      const { models: list, claude_code } = await listClaudeViaSdk(
        timeoutMs,
        env,
        allowUserInstall,
      );
      return {
        ...base,
        supported: true,
        models: parseClaudeModels(list),
        claude_code: claude_code ?? (await claudeCodeInfo(env, { allowUserInstall })),
      };
    }
    const bin = resolveBinary(spec, env);
    const binPath = bin ? locateBinary(bin, env) : null;
    if (!binPath) {
      return {
        ...base,
        supported: true,
        models: [],
        error: { code: 'missing-binary', message: `${bin} not found — ${spec.installHint}` },
      };
    }
    const run = opts.runCli ?? runCli;
    if (spec.executionPrerequisite) {
      let version: string | null;
      try {
        version = await run(binPath, ['--version'], timeoutMs);
      } catch {
        version = null;
      }
      const reason = spec.executionPrerequisite(version);
      if (reason) return { ...base, supported: false, models: [], reason };
    }
    if (runtime === 'codex') {
      return {
        ...base,
        supported: true,
        models: parseCodexModels(await run(binPath, ['debug', 'models'], timeoutMs)),
      };
    }
    if (runtime === 'antigravity') {
      return {
        ...base,
        supported: true,
        models: parseAgyModels(await run(binPath, ['models'], timeoutMs)),
      };
    }
    return {
      ...base,
      supported: true,
      models: parseOpencodeModels(await run(binPath, ['models'], timeoutMs)),
    };
  } catch (err) {
    return {
      ...base,
      supported: true,
      models: [],
      error: { code: 'list-failed', message: err instanceof Error ? err.message : String(err) },
    };
  }
}
