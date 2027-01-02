// packages/@monomind/cli/src/orgrt/agent-exec-provider.ts
/**
 * Provider and vendor resolution for `agent exec --runtime vercel` (#929)
 * plus read-only vendor-key discovery for `agent scan --json`.
 *
 * Keys are read ONLY from config (`monomind providers configure`) or
 * environment variables — never from CLI argv and never echoed into events
 * or scan output. Claude Free/Pro/Max subscription OAuth tokens are never
 * reused here; direct Anthropic calls require an API key (`ANTHROPIC_API_KEY`
 * or a configured provider entry).
 */

import { createRequire } from 'node:module';
import type { ExecErrorCode } from './agent-exec-errors.js';
import type { AgentExecOptions } from './agent-exec-options.js';
import { claudeSettingsEnv, claudeSettingsModel } from './claude-endpoint.js';
import { listConfiguredProviders, lookupConfiguredProvider } from './provider.js';
import { VERCEL_PROVIDERS } from './vercel-providers.js';
import type { VercelRunnerArgs } from './vercel-runner.js';

export type ResolvedExecProvider =
  | {
      vendor?: string;
      providerConfig?: VercelRunnerArgs['providerConfig'];
      model?: string;
    }
  | {
      error: { code: ExecErrorCode; message: string };
    };

const CLAUDE_OAUTH_ENV = 'CLAUDE_CODE_OAUTH_TOKEN';
const CLAUDE_OAUTH_PREFIX_RE = /^sk-ant-oat/i;

const FIRST_PARTY_VENDOR_HOSTS: Record<string, string> = {
  anthropic: 'api.anthropic.com',
  openai: 'api.openai.com',
  google: 'generativelanguage.googleapis.com',
};
const FIRST_PARTY_HOSTS = new Set(Object.values(FIRST_PARTY_VENDOR_HOSTS));
const BASE_URL_ENV: Record<string, string> = {
  anthropic: 'ANTHROPIC_BASE_URL',
  openai: 'OPENAI_BASE_URL',
};
const DEFAULT_VENDOR_BASE_URLS: Record<string, string> = {
  anthropic: 'https://api.anthropic.com/v1',
  openai: 'https://api.openai.com/v1',
};

function urlHostname(url: string): string | undefined {
  try {
    return new URL(url).hostname;
  } catch {
    return undefined;
  }
}

/** Resolve the base URL a Vercel provider will really send requests to:
 *  explicit `baseUrl`, then the vendor's `defaultBaseUrl`, then the SDK's
 *  base-URL env var (e.g. `ANTHROPIC_BASE_URL` for `anthropic`). */
export function effectiveVercelBaseUrl(
  vendor: string | undefined,
  baseUrl: string | undefined,
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>,
  fallbackToProcessEnv = true,
): string | undefined {
  const trimmed = baseUrl?.trim();
  if (trimmed) return trimmed;
  const def = vendor ? VERCEL_PROVIDERS[vendor] : undefined;
  if (def?.defaultBaseUrl) return def.defaultBaseUrl;
  const envName = vendor ? BASE_URL_ENV[vendor] : undefined;
  if (!envName) return undefined;
  const raw =
    env && envName in env ? env[envName] : fallbackToProcessEnv ? process.env[envName] : undefined;
  const fromEnv = raw?.trim();
  return fromEnv || undefined;
}

/** Base URL to pass to the Vercel SDK factory so per-turn `env` overrides
 *  (including clearing `ANTHROPIC_BASE_URL` when `process.env` has it set)
 *  reach the same endpoint `effectiveVercelBaseUrl` judged. */
export function vercelFactoryBaseUrl(
  vendor: string | undefined,
  baseUrl: string | undefined,
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>,
): string | undefined {
  const effective = effectiveVercelBaseUrl(vendor, baseUrl, env);
  if (effective) return effective;
  const envName = vendor ? BASE_URL_ENV[vendor] : undefined;
  if (envName && process.env[envName] !== undefined) return DEFAULT_VENDOR_BASE_URLS[vendor!];
  return undefined;
}

/** True when `url` points at Anthropic's own API host (`api.anthropic.com`). */
export function isAnthropicApiUrl(url: string | undefined): boolean {
  const trimmed = url?.trim();
  return Boolean(trimmed && urlHostname(trimmed) === FIRST_PARTY_VENDOR_HOSTS.anthropic);
}

/** True when a Vercel call targets Anthropic's own API (no custom base URL or gateway). */
export function isAnthropicFirstPartyEndpoint(
  vendor: string | undefined,
  baseUrl: string | undefined,
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>,
  fallbackToProcessEnv = true,
): boolean {
  const effective = effectiveVercelBaseUrl(vendor, baseUrl, env, fallbackToProcessEnv);
  if (effective) return isAnthropicApiUrl(effective);
  return vendor === 'anthropic';
}

/** True when a Vercel turn targets a custom or third-party endpoint rather than
 *  a first-party vendor API (Anthropic/OpenAI/Google on their own hosts). */
export function isThirdPartyVercelEndpoint(
  vendor: string | undefined,
  baseUrl: string | undefined,
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>,
  fallbackToProcessEnv = true,
): boolean {
  const effective = effectiveVercelBaseUrl(vendor, baseUrl, env, fallbackToProcessEnv);
  if (effective) {
    const host = urlHostname(effective);
    const expected = vendor ? FIRST_PARTY_VENDOR_HOSTS[vendor] : undefined;
    if (expected) return host !== expected;
    if (vendor === undefined || vendor === 'openai-compatible') {
      return !host || !FIRST_PARTY_HOSTS.has(host);
    }
    return true;
  }
  return vendor !== undefined && !(vendor in FIRST_PARTY_VENDOR_HOSTS);
}

/** True when a credential carries Anthropic's Claude subscription OAuth prefix. */
export function isClaudeSubscriptionOAuthToken(value: string | undefined): boolean {
  return Boolean(value && CLAUDE_OAUTH_PREFIX_RE.test(value.trim()));
}

/** Error message when a direct Anthropic first-party API call would actually
 *  send a Claude subscription OAuth token (forbidden by Anthropic terms; #929).
 *  Returns undefined for non-Anthropic vendors, custom base URLs / gateways,
 *  and whenever a configured non-OAuth key takes precedence over the env var. */
export function claudeSubscriptionOAuthError(
  vendor: string | undefined,
  baseUrl: string | undefined,
  creds: { apiKey?: string; authToken?: string } | undefined,
  envVarName?: string,
  envVal?: string,
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>,
): string | undefined {
  if (!isAnthropicFirstPartyEndpoint(vendor, baseUrl, env)) return undefined;
  const configCred = creds?.apiKey?.trim() || creds?.authToken?.trim();
  if (configCred) {
    return isClaudeSubscriptionOAuthToken(configCred)
      ? 'Claude subscription OAuth tokens cannot be used for direct Anthropic API calls; use an API key (e.g. ANTHROPIC_API_KEY) or --runtime claude.'
      : undefined;
  }
  if (envVarName && envVarName.trim().toUpperCase() === CLAUDE_OAUTH_ENV) {
    return `Claude subscription OAuth tokens (${CLAUDE_OAUTH_ENV}) cannot be used for direct Anthropic API calls; use an API key (e.g. ANTHROPIC_API_KEY) or --runtime claude.`;
  }
  if (isClaudeSubscriptionOAuthToken(envVal)) {
    return 'Claude subscription OAuth tokens cannot be used for direct Anthropic API calls; use an API key (e.g. ANTHROPIC_API_KEY) or --runtime claude.';
  }
  return undefined;
}

/**
 * Resolve `vendor`, `providerConfig` and fallback `model` for a `vercel`
 * agent-exec turn from explicit options, named providers (`monomind providers
 * configure`), and baseUrl/apiKeyEnv overrides.
 */
export function resolveExecProvider(opts: AgentExecOptions): ResolvedExecProvider {
  if (opts.runtime !== 'vercel') return { model: opts.model };

  const cwd = opts.cwd ?? process.cwd();
  const baseCfg = opts.providerConfig ? { ...opts.providerConfig } : undefined;

  if (opts.vendor && !VERCEL_PROVIDERS[opts.vendor]) {
    const known = Object.keys(VERCEL_PROVIDERS).sort().join(', ');
    return {
      error: {
        code: 'unsupported',
        message: `unknown vercel vendor "${opts.vendor}" (supported: ${known})`,
      },
    };
  }

  let named: ReturnType<typeof lookupConfiguredProvider>;
  if (opts.provider) {
    named = lookupConfiguredProvider(opts.provider, cwd);
    if (!named) {
      return {
        error: {
          code: 'auth',
          message: `provider "${opts.provider}" is not configured (run: monomind providers configure -p ${opts.provider} -k <api-key>)`,
        },
      };
    }
  } else if (opts.vendor && !baseCfg?.apiKey?.trim() && !baseCfg?.authToken?.trim()) {
    // Allow `monomind providers configure -p <vendor> -k ...` to supply a key
    // when the user selects `--vendor <vendor>` without `--provider`.
    const explicitEnvVar = opts.apiKeyEnv ?? baseCfg?.apiKeyEnv;
    const envVar = explicitEnvVar ?? VERCEL_PROVIDERS[opts.vendor].envVar;
    const envVal = envVar
      ? opts.env && envVar in opts.env
        ? opts.env[envVar]
        : process.env[envVar]
      : undefined;
    // Treat an ambient Anthropic subscription OAuth token as unset on
    // Anthropic's own API so `--vendor anthropic` falls back to a configured
    // key just as `agent scan` advertises.
    const ambientAnthropicOAuth =
      !explicitEnvVar &&
      isAnthropicFirstPartyEndpoint(opts.vendor, opts.baseUrl ?? baseCfg?.baseUrl, opts.env) &&
      isClaudeSubscriptionOAuthToken(envVal);
    if (!envVal?.trim() || ambientAnthropicOAuth) {
      named = lookupConfiguredProvider(opts.vendor, cwd);
    }
  }

  const baseUrl = opts.baseUrl ?? baseCfg?.baseUrl ?? named?.baseUrl;
  const namedLower = named?.name.toLowerCase();
  const vendor =
    opts.vendor ??
    baseCfg?.vendor ??
    (namedLower && VERCEL_PROVIDERS[namedLower]
      ? namedLower
      : baseUrl
        ? 'openai-compatible'
        : undefined);

  const apiKeyEnv = opts.apiKeyEnv ?? baseCfg?.apiKeyEnv;
  const effectiveEnvVar = apiKeyEnv ?? (vendor ? VERCEL_PROVIDERS[vendor]?.envVar : undefined);
  const envVal = effectiveEnvVar
    ? opts.env && effectiveEnvVar in opts.env
      ? opts.env[effectiveEnvVar]
      : process.env[effectiveEnvVar]
    : undefined;
  const resolvedKey = baseCfg?.apiKey?.trim() || named?.apiKey?.trim() || undefined;
  const resolvedAuth = baseCfg?.authToken?.trim() || undefined;
  const keyField = 'apiKey' as const;
  const authField = 'authToken' as const;
  const oauthError = claudeSubscriptionOAuthError(
    vendor,
    baseUrl,
    { [keyField]: resolvedKey, [authField]: resolvedAuth },
    effectiveEnvVar,
    envVal,
    opts.env,
  );
  if (oauthError) {
    return { error: { code: 'auth', message: oauthError } };
  }
  const model = opts.model ?? named?.model;

  const hasCfg = Boolean(baseCfg || vendor || baseUrl || apiKeyEnv || resolvedKey || resolvedAuth);
  const providerConfig: VercelRunnerArgs['providerConfig'] = hasCfg
    ? {
        ...baseCfg,
        kind: baseCfg?.kind ?? 'vercel-api-key',
        ...(vendor ? { vendor } : {}),
        ...(baseUrl ? { baseUrl } : {}),
        ...(apiKeyEnv ? { apiKeyEnv } : {}),
        ...(resolvedKey ? { [keyField]: resolvedKey } : {}),
        ...(resolvedAuth ? { [authField]: resolvedAuth } : {}),
      }
    : undefined;

  return { vendor, providerConfig, model };
}

/** Variables a runtime takes its model from when none is passed to it. */
const MODEL_ENV: Record<string, string> = {
  claude: 'ANTHROPIC_MODEL',
  cline: 'CLINE_MODEL',
  qwen: 'OPENAI_MODEL',
  'qwen-rpc': 'OPENAI_MODEL',
};

/** The model a turn without `--model` (or a named provider's) would pick up
 *  from the environment or, on claude, from its settings files. */
export function defaultedModel(opts: AgentExecOptions): string | undefined {
  const key = MODEL_ENV[opts.runtime];
  if (!key) return undefined;
  const env = { ...process.env, ...opts.env };
  if (opts.runtime !== 'claude') return env[key];
  const sources = opts.settings ?? [];
  const cwd = opts.cwd ?? process.cwd();
  return (
    claudeSettingsEnv(sources, cwd, env)[key] || env[key] || claudeSettingsModel(sources, cwd, env)
  );
}

/** True when the in-process `ai` SDK package can be resolved. Read-only. */
export function isVercelSdkAvailable(): boolean {
  try {
    createRequire(import.meta.url).resolve('ai');
    return true;
  } catch {
    return false;
  }
}

/**
 * Sorted vendor/provider names that have an API key configured in `env` or in
 * project config (`monomind providers configure`). Returns names ONLY — never
 * any key value or prefix.
 */
export function configuredVercelVendors(
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): string[] {
  const names = new Set<string>();
  for (const [vendor, def] of Object.entries(VERCEL_PROVIDERS)) {
    const val = def.envVar ? env[def.envVar]?.trim() : undefined;
    if (!val) continue;
    if (
      isAnthropicFirstPartyEndpoint(vendor, def.defaultBaseUrl, env, false) &&
      isClaudeSubscriptionOAuthToken(val)
    ) {
      continue;
    }
    names.add(vendor);
  }
  for (const entry of listConfiguredProviders(cwd)) {
    if (!entry.apiKey?.trim()) continue;
    const lower = entry.name.toLowerCase();
    const vendor = VERCEL_PROVIDERS[lower]
      ? lower
      : entry.baseUrl
        ? 'openai-compatible'
        : undefined;
    if (
      isAnthropicFirstPartyEndpoint(vendor, entry.baseUrl, env, false) &&
      isClaudeSubscriptionOAuthToken(entry.apiKey)
    ) {
      continue;
    }
    names.add(VERCEL_PROVIDERS[lower] ? lower : entry.name);
  }
  return [...names].sort();
}
