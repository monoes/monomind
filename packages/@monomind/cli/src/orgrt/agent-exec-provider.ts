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

/** True when a credential carries Anthropic's Claude subscription OAuth prefix. */
export function isClaudeSubscriptionOAuthToken(value: string | undefined): boolean {
  return Boolean(value && CLAUDE_OAUTH_PREFIX_RE.test(value.trim()));
}

/** Error message when a direct-API call tries to reuse a Claude subscription
 *  OAuth token (forbidden by Anthropic terms; #929 constraint). */
export function claudeSubscriptionOAuthError(
  envVarName?: string,
  credential?: string,
): string | undefined {
  if (envVarName && envVarName.trim().toUpperCase() === CLAUDE_OAUTH_ENV) {
    return `Claude subscription OAuth tokens (${CLAUDE_OAUTH_ENV}) cannot be used for direct API calls; use an API key (e.g. ANTHROPIC_API_KEY) or --runtime claude.`;
  }
  if (isClaudeSubscriptionOAuthToken(credential)) {
    return 'Claude subscription OAuth tokens cannot be used for direct API calls; use an API key (e.g. ANTHROPIC_API_KEY) or --runtime claude.';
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
  } else if (opts.vendor && !baseCfg?.apiKey && !baseCfg?.authToken) {
    // Allow `monomind providers configure -p <vendor> -k ...` to supply a key
    // when the user selects `--vendor <vendor>` without `--provider`.
    const envVar = opts.apiKeyEnv ?? baseCfg?.apiKeyEnv ?? VERCEL_PROVIDERS[opts.vendor].envVar;
    const envVal = envVar
      ? opts.env && envVar in opts.env
        ? opts.env[envVar]
        : process.env[envVar]
      : undefined;
    if (!envVal?.trim()) {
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
  const resolvedKey = baseCfg?.apiKey ?? named?.apiKey;
  const resolvedAuth = baseCfg?.authToken;
  const oauthError =
    claudeSubscriptionOAuthError(apiKeyEnv, resolvedKey) ??
    claudeSubscriptionOAuthError(effectiveEnvVar, resolvedAuth ?? envVal);
  if (oauthError) {
    return { error: { code: 'auth', message: oauthError } };
  }
  const model = opts.model ?? named?.model;

  const hasCfg = Boolean(baseCfg || vendor || baseUrl || apiKeyEnv || resolvedKey || resolvedAuth);
  const keyField = 'apiKey' as const;
  const authField = 'authToken' as const;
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
    if (val && !isClaudeSubscriptionOAuthToken(val)) {
      names.add(vendor);
    }
  }
  for (const entry of listConfiguredProviders(cwd)) {
    if (!entry.apiKey?.trim() || isClaudeSubscriptionOAuthToken(entry.apiKey)) continue;
    const lower = entry.name.toLowerCase();
    names.add(VERCEL_PROVIDERS[lower] ? lower : entry.name);
  }
  return [...names].sort();
}
