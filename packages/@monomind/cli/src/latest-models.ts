// packages/@monomind/cli/src/latest-models.ts
/**
 * The newest model of a family, never an older one, resolved when it is asked
 * for. The answer is the newest of two sources:
 *
 *  - the live catalog: each runtime's own model list, cached by
 *    `refreshLatestModels` (org start, `agent models`) in
 *    ~/.monomind/latest-models.json, so a new release is picked up with no code
 *    change;
 *  - LATEST_FLOOR: the newest ids known when this release was cut. A runtime's
 *    catalog can lag a usable model (Claude Code's `haiku` alias was still 4.5
 *    when `claude-haiku-5-5` already ran), so the floor keeps a stale or empty
 *    catalog from ever pulling a default back.
 *
 * Blocked models (model-guard.ts) never count, so nothing here can choose one.
 * The one exception is judging a pin the user already made on a blocked family:
 * it can be called superseded, never replaced by `currentModel`.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { isBlockedModel } from './model-guard.js';

export type ModelRuntime = 'claude' | 'codex' | 'antigravity';
type Version = [number, number];
export interface ParsedModel {
  runtime: ModelRuntime;
  family: string;
  version: Version;
}

const CLAUDE = /^claude-(opus|sonnet|haiku|fable)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?(?:\[1m\])?$/;
/** The older naming: `claude-3-5-haiku-20241022`, `claude-3-opus-latest`. */
const CLAUDE_3 = /^claude-3(?:-(\d))?-(opus|sonnet|haiku)(?:-(?:\d{8}|latest))?(?:\[1m\])?$/;
const CODEX = /^gpt-(\d+)(?:\.(\d+))?-(terra|sol|luna|astra)$/;
const ANTIGRAVITY =
  /^gemini-(?:(\d+)(?:\.(\d+))?-)?(flash|pro|argon|carbon|neon|hydrogen|helium)-(low|medium|high|xhigh)$/;

/** Runtime, family and version of a model id; null for a name this does not
 *  judge (aliases such as `opus`, other vendors). */
export function parseModelId(id: string): ParsedModel | null {
  let m = CLAUDE.exec(id);
  if (m) return { runtime: 'claude', family: m[1], version: [Number(m[2]), Number(m[3] ?? 0)] };
  m = CLAUDE_3.exec(id);
  if (m) return { runtime: 'claude', family: m[2], version: [3, Number(m[1] ?? 0)] };
  m = CODEX.exec(id);
  if (m) return { runtime: 'codex', family: m[3], version: [Number(m[1]), Number(m[2] ?? 0)] };
  m = ANTIGRAVITY.exec(id);
  if (m) {
    return {
      runtime: 'antigravity',
      family: `${m[3]}-${m[4]}`,
      version: [Number(m[1] ?? 0), Number(m[2] ?? 0)],
    };
  }
  return null;
}

const newer = (a: Version, b: Version): boolean => a[0] > b[0] || (a[0] === b[0] && a[1] > b[1]);

function highest(
  ids: readonly string[],
  runtime: ModelRuntime,
  family: string,
  allowBlocked: boolean,
): string | undefined {
  let best: { id: string; version: Version } | undefined;
  for (const id of ids) {
    const p = parseModelId(id);
    if (!p || p.runtime !== runtime || p.family !== family) continue;
    if (!allowBlocked && isBlockedModel(id)) continue;
    if (!best || newer(p.version, best.version)) best = { id, version: p.version };
  }
  return best?.id.replace(/\[1m\]$/, '');
}

/** The highest version of `family` among `ids`, ignoring blocked models. */
export function newestModel(
  ids: readonly string[],
  runtime: ModelRuntime,
  family: string,
): string | undefined {
  return highest(ids, runtime, family, false);
}

/** The newest ids known at this release. Raise these when a family ships. */
export const LATEST_FLOOR: Record<ModelRuntime, Record<string, string>> = {
  claude: {
    opus: 'claude-opus-5-6',
    sonnet: 'claude-sonnet-5-6',
    haiku: 'claude-haiku-5-5',
    // Only to judge a pin the user made: latestModel never returns it (blocked).
    fable: 'claude-fable-5-1',
  },
  codex: { terra: 'gpt-6.1-terra' },
  antigravity: {
    'flash-high': 'gemini-3.8-flash-high',
    'helium-high': 'gemini-helium-high',
  },
};

/** The full id behind a claude family alias (`opus`, `Fable`, `fable[1m]`);
 *  undefined for anything else. */
export function claudeAliasId(alias: string): string | undefined {
  return LATEST_FLOOR.claude[alias.toLowerCase().replace(/\[1m\]$/, '')];
}

/** The newest Sonnet known at this release: the floor under the default
 *  Claude model, for consumers that need a fixed value (price aliases, tests).
 *  Never used to route; routing calls defaultClaudeModel()
 *  (orgrt/vercel-providers.ts, which re-exports this). */
export const DEFAULT_CLAUDE_MODEL = LATEST_FLOOR.claude.sonnet;

type Catalog = Partial<Record<ModelRuntime, string[]>>;
type CatalogVersions = Partial<Record<ModelRuntime, string>>;
const RUNTIMES: ModelRuntime[] = ['claude', 'codex', 'antigravity'];

export const catalogFile = (): string => join(homedir(), '.monomind', 'latest-models.json');

function readRaw(file: string): Record<string, unknown> {
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  } catch {
    return {};
  }
}

function readVersions(file: string): CatalogVersions {
  const raw = readRaw(file)._versions;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: CatalogVersions = {};
  for (const r of RUNTIMES) {
    const v = (raw as Record<string, unknown>)[r];
    if (typeof v === 'string' && v) out[r] = v;
  }
  return out;
}

/** The cached catalog; empty when the file is missing or unreadable. */
export function readCatalog(file: string = catalogFile()): Catalog {
  const raw = readRaw(file);
  const out: Catalog = {};
  for (const r of RUNTIMES) {
    const v = raw[r];
    if (Array.isArray(v)) out[r] = v.filter((x): x is string => typeof x === 'string');
  }
  return out;
}

function writeCatalog(
  file: string,
  catalog: Catalog,
  updatedAt?: number,
  versions?: CatalogVersions,
): void {
  mkdirSync(dirname(file), { recursive: true });
  const stamp = updatedAt ?? readRaw(file)._updatedAt;
  const vers = versions ?? readVersions(file);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(
    tmp,
    JSON.stringify(
      {
        ...catalog,
        ...(Object.keys(vers).length ? { _versions: vers } : {}),
        ...(stamp === undefined ? {} : { _updatedAt: stamp }),
      },
      null,
      2,
    ),
  );
  renameSync(tmp, file);
}

/** Stores one runtime's model list (what `agent models` just read) without
 *  touching the other runtimes or the refresh clock. Blocked models are dropped. */
export function recordCatalog(
  runtime: ModelRuntime,
  ids: readonly string[],
  opts: { file?: string; version?: string } = {},
): void {
  const file = opts.file ?? catalogFile();
  const clean = ids.filter((id) => !isBlockedModel(id));
  if (!clean.length) return;
  const versions = opts.version ? { ...readVersions(file), [runtime]: opts.version } : undefined;
  writeCatalog(file, { ...readCatalog(file), [runtime]: clean }, undefined, versions);
}

/** The newest model of `family` for `runtime`: the live catalog or the floor,
 *  whichever is newer. */
export function latestModel(
  runtime: ModelRuntime,
  family: string,
  opts: { file?: string } = {},
): string {
  const floor = LATEST_FLOOR[runtime][family];
  const best = newestModel(
    [...(floor ? [floor] : []), ...(readCatalog(opts.file)[runtime] ?? [])],
    runtime,
    family,
  );
  if (!best) throw new Error(`no known ${runtime} model of family "${family}"`);
  return best;
}

/** The newer model of its family, when `model` is older than the newest of the
 *  floor, the catalog and `also` (a list being filtered); undefined for a current
 *  pin or a name not judged. A blocked pin is compared within its own blocked
 *  family, so the answer for one is blocked too. */
export function outdatedModelHint(
  model: string,
  opts: { file?: string; also?: readonly string[] } = {},
): string | undefined {
  const p = parseModelId(model);
  if (!p) return undefined;
  const floor = LATEST_FLOOR[p.runtime][p.family];
  const catalog = readCatalog(opts.file)[p.runtime] ?? [];
  const best = highest(
    [...(floor ? [floor] : []), ...catalog, ...(opts.also ?? [])],
    p.runtime,
    p.family,
    isBlockedModel(model),
  );
  const bp = best ? parseModelId(best) : null;
  return best && bp && newer(bp.version, p.version) ? best : undefined;
}

/** What a pin runs on: the newest of its family when it is superseded. A blocked
 *  pin comes back unchanged, for the model guard to refuse as the user named it. */
export function currentModel(model: string, opts: { file?: string } = {}): string {
  return isBlockedModel(model) ? model : (outdatedModelHint(model, opts) ?? model);
}

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)$/;

/** True when both strings are `x.y.z` semvers and `a` is strictly older than `b`.
 *  Prevents a daemon running an older bundled SDK from overwriting a fresher
 *  catalog discovered on the host by a newer user-installed CLI. */
function semverOlder(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  const ma = SEMVER_RE.exec(a);
  const mb = SEMVER_RE.exec(b);
  if (!ma || !mb) return false;
  for (let i = 1; i <= 3; i++) {
    const na = Number(ma[i]);
    const nb = Number(mb[i]);
    if (na !== nb) return na < nb;
  }
  return false;
}

/** Re-reads each runtime's model list (`list`) into the cache. A runtime whose
 *  listing fails keeps its old entry. Skipped while the cache is younger than
 *  `maxAgeMs`, unless `version` reports a different installed CLI version for
 *  a runtime than `_versions[runtime]` (and not an older semver), in which case
 *  that runtime is refreshed. The real listers live with the runtimes
 *  (orgrt/agent-models.ts runtimeModelIds), which pass them in, so this module
 *  never imports orgrt. */
export async function refreshLatestModels(opts: {
  file?: string;
  now?: () => number;
  maxAgeMs?: number;
  list: (runtime: ModelRuntime) => Promise<string[]>;
  version?: (runtime: ModelRuntime) => Promise<string | undefined>;
}): Promise<void> {
  const file = opts.file ?? catalogFile();
  const now = (opts.now ?? Date.now)();
  const updatedAt = Number(readRaw(file)._updatedAt);
  const fresh =
    opts.maxAgeMs !== undefined && Number.isFinite(updatedAt) && now - updatedAt < opts.maxAgeMs;
  const prevVersions = readVersions(file);
  const detected: CatalogVersions = {};
  if (opts.version) {
    const versionFn = opts.version;
    await Promise.all(
      RUNTIMES.map(async (runtime) => {
        try {
          const v = await versionFn(runtime);
          if (v) detected[runtime] = v;
        } catch {
          /* ignore version probe failures */
        }
      }),
    );
  }
  const isDowngrade = (r: ModelRuntime) => semverOlder(detected[r], prevVersions[r]);
  const toRefresh = fresh
    ? RUNTIMES.filter(
        (r) => detected[r] !== undefined && detected[r] !== prevVersions[r] && !isDowngrade(r),
      )
    : RUNTIMES.filter((r) => !isDowngrade(r));
  if (!toRefresh.length) return;
  const { list } = opts;
  const next: Catalog = readCatalog(file);
  const nextVersions: CatalogVersions = { ...prevVersions };
  await Promise.all(
    toRefresh.map(async (runtime) => {
      try {
        const ids = (await list(runtime)).filter((id) => !isBlockedModel(id));
        if (ids.length) {
          next[runtime] = ids;
          if (detected[runtime]) nextVersions[runtime] = detected[runtime];
        }
      } catch {
        /* keep the old entry and version */
      }
    }),
  );
  writeCatalog(file, next, fresh ? updatedAt : now, nextVersions);
}

/** The ids a runtime's model list names: each entry's id and resolved id. */
export function catalogIds(models: readonly { id: string; resolved_id?: string }[]): string[] {
  return models.flatMap((m) => [m.id, m.resolved_id].filter((x): x is string => !!x));
}
