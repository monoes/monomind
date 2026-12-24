/**
 * Config File Manager
 * Shared JSON config file persistence with atomic writes and Zod validation
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/** Config file search paths in priority order */
const CONFIG_FILENAMES = ['monomind.config.json', '.monomind/config.json'];

/**
 * Default config values.
 *
 * IMPORTANT: never hand this object (or a shallow `{ ...DEFAULT_CONFIG }`
 * copy) out directly — its nested sections (`agents`, `coordination`, `memory`, ...)
 * would be shared-by-reference with every caller, so one caller mutating
 * `config.coordination.maxAgents` would silently corrupt this module-level constant
 * for the rest of the process. Always hand out `cloneDefaultConfig()`.
 */
const DEFAULT_CONFIG: Record<string, unknown> = {
  version: '3.5',
  agents: {
    defaultType: 'coder',
    autoSpawn: false,
    maxConcurrent: 8,
    timeout: 300000,
    providers: [],
  },
  coordination: {
    topology: 'hierarchical',
    maxAgents: 8,
    autoScale: false,
    coordinationStrategy: 'leader',
    healthCheckInterval: 30000,
  },
  memory: {
    backend: 'hybrid',
    persistPath: './data/memory',
    cacheSize: 1000,
    vectorDimension: 384,
  },
  mcp: {
    serverHost: 'localhost',
    serverPort: 3000,
    autoStart: false,
    transportType: 'stdio',
    tools: [],
  },
  cli: {
    colorOutput: true,
    interactive: true,
    verbosity: 'normal',
    outputFormat: 'text',
    progressStyle: 'spinner',
    // Opt-in local usage counters (services/usage-counters.ts). Off by default.
    usageCounters: false,
  },
  hooks: {
    enabled: true,
    autoExecute: true,
    hooks: [],
  },
  neural: {
    enabled: true,
    disableNative: false,
    sona: {
      mode: 'balanced',
    },
  },
};

/**
 * Read-time migration: the `monoswarm` section (topology, maxAgents, ...) was
 * renamed `coordination`. An old file keeps working — its `monoswarm` values
 * are moved under `coordination` (values already under `coordination` win).
 */
function migrateLegacyConfig(config: Record<string, unknown>): Record<string, unknown> {
  const legacy = config.monoswarm;
  if (legacy === undefined) return config;
  delete config.monoswarm;
  if (typeof legacy === 'object' && legacy !== null && !Array.isArray(legacy)) {
    const current = config.coordination;
    config.coordination = {
      ...(legacy as Record<string, unknown>),
      ...(typeof current === 'object' && current !== null ? (current as object) : {}),
    };
  }
  return config;
}

/** `monoswarm.maxAgents` -> `coordination.maxAgents` (old key spellings still work). */
function normalizeConfigKey(key: string): string {
  return /^monoswarm(\.|$)/.test(key) ? `coordination${key.slice('monoswarm'.length)}` : key;
}

/**
 * Deep-clone the default config so every caller gets its own independent
 * object graph. `{ ...DEFAULT_CONFIG }` is only a shallow copy — its nested
 * sub-configs (`agents`, `coordination`, `memory`, ...) would remain the SAME
 * object references as the module-level constant, so mutating a nested
 * field on one caller's copy would corrupt the shared default for every
 * subsequent caller in the process.
 */
function cloneDefaultConfig(): Record<string, unknown> {
  return structuredClone(DEFAULT_CONFIG);
}

/**
 * Exposed read-only for callers that need to agree with this module's defaults
 * instead of hardcoding their own.
 *
 * NOTE: its only external consumer was src/config-adapter.ts, deleted 2026-07
 * (it converted to/from a "SystemConfig" shape that no longer exists — the type
 * had already decayed to `any` — and was imported by nothing but its own two
 * test files). The export is kept as the intended extension point; it is
 * currently unused outside this module. Do not read a live caller into it.
 */
export { DEFAULT_CONFIG };

/** Top-level sections `set()` and `importFrom()` accept */
const KNOWN_SECTIONS = new Set([
  'version',
  'agents',
  'monoswarm', // legacy spelling of `coordination`, migrated on read
  'coordination',
  'memory',
  'mcp',
  'cli',
  'hooks',
  'neural',
  'providers',
  'offline',
]);

export class ConfigFileManager {
  private configPath: string | null = null;
  private config: Record<string, unknown> | null = null;
  /** The file and reason of the last load() that found a config but could not read/parse it */
  loadError: { path: string; message: string } | null = null;
  private loadErrorWarned = false;

  /** Find config file in search paths starting from cwd */
  findConfig(cwd: string): string | null {
    for (const filename of CONFIG_FILENAMES) {
      const candidate = path.resolve(cwd, filename);
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }
    // Check env var — must resolve within project root
    const envPath = process.env.MONOMIND_CONFIG;
    if (envPath) {
      const resolved = path.resolve(envPath);
      const projectRoot = path.resolve(cwd);
      if (
        (resolved.startsWith(projectRoot + path.sep) || resolved === projectRoot) &&
        fs.existsSync(resolved)
      ) {
        return resolved;
      }
    }
    return null;
  }

  /**
   * Load config from an EXACT file path (used by `--config <file>` / `-c`).
   * Unlike load()/findConfig(), this never falls back to directory search —
   * an explicitly-named config file that doesn't exist or fails to parse is
   * an error, not a silent fallback to defaults or an unrelated file in the
   * same directory.
   */
  loadExact(filePath: string): Record<string, unknown> {
    const resolved = path.resolve(filePath);
    if (!fs.existsSync(resolved)) {
      throw new Error(`Config file not found: ${resolved}`);
    }
    let content: string;
    try {
      content = fs.readFileSync(resolved, 'utf-8');
    } catch (err) {
      throw new Error(
        `Failed to read config file ${resolved}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(content);
    } catch (err) {
      throw new Error(
        `Failed to parse config file ${resolved}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    this.configPath = resolved;
    this.config = migrateLegacyConfig(sanitizeConfigObject(parsed) as Record<string, unknown>);
    return this.config;
  }

  /** Load config from file, returns null if not found */
  load(cwd: string): Record<string, unknown> | null {
    this.configPath = this.findConfig(cwd);
    if (!this.configPath) {
      this.config = null;
      this.loadError = null;
      return null;
    }
    try {
      const content = fs.readFileSync(this.configPath, 'utf-8');
      const parsed = JSON.parse(content);
      this.config = migrateLegacyConfig(sanitizeConfigObject(parsed) as Record<string, unknown>);
      this.loadError = null;
      return this.config;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.loadError = { path: this.configPath, message };
      this.config = null;
      return null;
    }
  }

  /** A warning for the current load error, returned once per process (then null) */
  takeLoadWarning(): string | null {
    if (!this.loadError || this.loadErrorWarned) return null;
    this.loadErrorWarned = true;
    return `Ignoring unreadable config file ${this.loadError.path} (${this.loadError.message}); using defaults`;
  }

  /** Get the current config, loading if needed */
  getConfig(cwd: string): Record<string, unknown> {
    if (this.config === null) {
      this.load(cwd);
    }
    return this.config ?? cloneDefaultConfig();
  }

  /** Get a nested config value by dot-separated key */
  get(cwd: string, key: string): unknown {
    const config = this.getConfig(cwd);
    return getNestedValue(config, normalizeConfigKey(key));
  }

  /** Set a nested config value by dot-separated key.
   * Enforces top-level section allowlist (mirroring importFrom) and recursively
   * sanitises the value to strip prototype-pollution keys before persistence.
   *
   * Re-reads the file from disk inside the write to guard against the
   * read-modify-write credential-clobber race. Without the re-read, two
   * concurrent `monomind providers configure` calls would each see the
   * original config, mutate locally, and the second writer would silently
   * drop the first writer's API key.
   */
  set(cwd: string, key: string, value: unknown): void {
    const topSection = String(key).split('.')[0];
    if (!KNOWN_SECTIONS.has(topSection)) {
      throw new Error(
        `Unknown config section: "${topSection}". Allowed: ${[...KNOWN_SECTIONS].join(', ')}`,
      );
    }
    const sanitisedValue = sanitizeConfigObject(value);
    const targetPath = this.writeTarget(cwd);
    const onDisk = this.readOnDisk(targetPath);
    setNestedValue(onDisk, normalizeConfigKey(key), sanitisedValue);
    this.writeAtomic(targetPath, onDisk);
    this.config = onDisk;
    this.configPath = targetPath;
  }

  private writeTarget(cwd: string): string {
    return this.configPath ?? this.findConfig(cwd) ?? path.resolve(cwd, CONFIG_FILENAMES[0]);
  }

  /** Re-read from disk inside the write window, not a possibly-stale this.config cache: not
   * cross-process atomic without a flock, but with the atomic rename it closes the common
   * credential-clobber window where two CLIs interleave their getConfig→set→write cycles. */
  private readOnDisk(targetPath: string): Record<string, unknown> {
    let onDisk: Record<string, unknown> = cloneDefaultConfig();
    if (fs.existsSync(targetPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(targetPath, 'utf-8'));
        onDisk = migrateLegacyConfig(sanitizeConfigObject(parsed) as Record<string, unknown>);
      } catch (e) {
        // The file exists but failed to parse — do NOT fall through to
        // cloneDefaultConfig() and write that back. This config can hold
        // provider API keys (see this method's doc comment above); silently
        // "recovering" a momentarily-corrupt file by overwriting it with
        // defaults-plus-the-new-key discards every real credential in it.
        if (process.env.DEBUG || process.env.MONOMIND_DEBUG)
          console.error('[config-file-manager] failed to parse existing config file:', e);
        throw new Error(
          `Config file exists but is unreadable/corrupt: ${targetPath}. Refusing to overwrite it — fix or remove the file manually, then retry.`,
        );
      }
    }
    return onDisk;
  }

  /** Create a new config file with defaults */
  create(cwd: string, overrides?: Record<string, unknown>, force?: boolean): string {
    const targetPath = path.resolve(cwd, CONFIG_FILENAMES[0]);
    if (fs.existsSync(targetPath) && !force) {
      throw new Error(`Config file already exists: ${targetPath}. Use --force to overwrite.`);
    }
    const config = {
      ...cloneDefaultConfig(),
      ...(overrides ? (sanitizeConfigObject(overrides) as Record<string, unknown>) : {}),
    };
    this.writeAtomic(targetPath, config);
    this.config = config;
    this.configPath = targetPath;
    return targetPath;
  }

  /** Reset config to defaults */
  reset(cwd: string): string {
    const targetPath = this.configPath ?? path.resolve(cwd, CONFIG_FILENAMES[0]);
    const fresh = cloneDefaultConfig();
    this.writeAtomic(targetPath, fresh);
    this.config = fresh;
    this.configPath = targetPath;
    return targetPath;
  }

  /** Export config to a specific path */
  exportTo(cwd: string, exportPath: string): void {
    const config = this.getConfig(cwd);
    const resolved = path.resolve(cwd, exportPath);
    const projectRoot = path.resolve(cwd);
    if (!resolved.startsWith(projectRoot + path.sep) && resolved !== projectRoot) {
      throw new Error('Export path must be within the project directory');
    }
    this.writeAtomic(resolved, config);
  }

  /** Import config from a specific path; `merge` deep-merges it onto the on-disk config */
  importFrom(cwd: string, importPath: string, options: { merge?: boolean } = {}): void {
    const resolved = path.resolve(cwd, importPath);
    // Guard against path traversal: the resolved path must be within the
    // project cwd or the user's home directory.  Without this check an
    // automated script can pass "/etc/passwd" or "../../.env" and exfiltrate
    // files outside the project tree.
    const projectRoot = path.resolve(cwd);
    const home = os.homedir();
    const isUnderProject = resolved === projectRoot || resolved.startsWith(projectRoot + path.sep);
    const isUnderHome = resolved === home || resolved.startsWith(home + path.sep);
    if (!isUnderProject && !isUnderHome) {
      throw new Error(
        `Import path must be within the project directory or home directory: ${resolved}`,
      );
    }
    if (!fs.existsSync(resolved)) {
      throw new Error(`Import file not found: ${resolved}`);
    }
    const content = fs.readFileSync(resolved, 'utf-8');
    let importedRaw: unknown;
    try {
      importedRaw = JSON.parse(content);
    } catch {
      throw new Error(`Invalid JSON in import file: ${resolved}`);
    }
    if (typeof importedRaw !== 'object' || importedRaw === null || Array.isArray(importedRaw)) {
      throw new Error('Import file must contain a JSON object');
    }
    // Recursively strip prototype-pollution keys at every nesting level —
    // KNOWN_SECTIONS only validates top-level keys, leaving nested
    // {agents:{providers:[{__proto__:{...}}]}} unsanitized.
    const imported = migrateLegacyConfig(
      sanitizeConfigObject(importedRaw) as Record<string, unknown>,
    );
    for (const key of Object.keys(imported)) {
      if (!KNOWN_SECTIONS.has(key)) {
        throw new Error(`Unknown config section: "${key}"`);
      }
    }
    const targetPath = this.writeTarget(cwd);
    const next = options.merge ? deepMerge(this.readOnDisk(targetPath), imported) : imported;
    this.writeAtomic(targetPath, next);
    this.config = next;
    this.configPath = targetPath;
  }

  /** Get the path to the current config file */
  getConfigPath(): string | null {
    return this.configPath;
  }

  /** Get default config */
  getDefaults(): Record<string, unknown> {
    return cloneDefaultConfig();
  }

  /** Atomic write with restrictive 0o600 mode.
   * SECURITY: this config file may contain API keys (per `commands/providers.ts`).
   * Without explicit mode the file inherits the umask (typically 0o644 →
   * world-readable). Set 0o600 on tmp file BEFORE rename, then re-chmod after
   * rename in case the rename target had a more permissive mode.
   */
  private writeAtomic(filePath: string, data: Record<string, unknown>): void {
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const tmpPath = `${filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmpPath, filePath);
    try {
      fs.chmodSync(filePath, 0o600);
    } catch {
      /* best effort */
    }
  }
}

const FORBIDDEN_KEY_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Recursively strip prototype-pollution keys from a parsed JSON object before
 * it lands in this.config or is persisted back to disk. JSON.parse alone does
 * not pollute, but downstream consumers that shallow-merge config values
 * (Object.assign, spread) would propagate poisoned keys; persisting them back
 * to disk also makes the pollution survive restarts.
 */
function sanitizeConfigObject(value: unknown, depth = 0): unknown {
  if (depth > 32) return null;
  if (Array.isArray(value)) return value.map((v) => sanitizeConfigObject(v, depth + 1));
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_KEY_SEGMENTS.has(k)) continue;
      out[k] = sanitizeConfigObject(v, depth + 1);
    }
    return out;
  }
  return value;
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

/** Merge `source` onto `target`: nested objects merge, everything else (arrays too) is replaced */
function deepMerge(target: Record<string, unknown>, source: Record<string, unknown>) {
  for (const [k, v] of Object.entries(source)) {
    target[k] = isPlainObject(v) && isPlainObject(target[k]) ? deepMerge(target[k], v) : v;
  }
  return target;
}

/** Get a nested value by dot-separated key */
function getNestedValue(obj: Record<string, unknown>, key: string): unknown {
  const parts = key.split('.');
  for (const part of parts) {
    if (FORBIDDEN_KEY_SEGMENTS.has(part)) return undefined;
  }
  let current: unknown = obj;
  for (const part of parts) {
    if (current === null || current === undefined || typeof current !== 'object') {
      return undefined;
    }
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

/** Set a nested value by dot-separated key */
function setNestedValue(obj: Record<string, unknown>, key: string, value: unknown): void {
  const parts = key.split('.');
  for (const part of parts) {
    if (FORBIDDEN_KEY_SEGMENTS.has(part)) {
      throw new Error(`Forbidden config key segment: "${part}"`);
    }
  }
  let current: Record<string, unknown> = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    const part = parts[i];
    if (!(part in current) || typeof current[part] !== 'object' || current[part] === null) {
      current[part] = {};
    }
    current = current[part] as Record<string, unknown>;
  }
  current[parts[parts.length - 1]] = value;
}

/** Parse a string value to the appropriate type */
export function parseConfigValue(value: string): unknown {
  if (value === 'true') return true;
  if (value === 'false') return false;
  if (/^\d+$/.test(value)) return parseInt(value, 10);
  if (/^\d+\.\d+$/.test(value)) return parseFloat(value);
  try {
    const parsed = JSON.parse(value);
    if (typeof parsed === 'object') return parsed;
  } catch {
    /* not JSON, use as string */
  }
  return value;
}

/** Singleton instance */
export const configManager = new ConfigFileManager();
