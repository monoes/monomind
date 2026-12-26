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
  const resolvedKey = baseCfg?.apiKey ?? named?.apiKey;
  const resolvedAuth = baseCfg?.authToken;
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
    if (def.envVar && env[def.envVar]?.trim()) {
      names.add(vendor);
    }
  }
  for (const entry of listConfiguredProviders(cwd)) {
    if (!entry.apiKey?.trim()) continue;
    const lower = entry.name.toLowerCase();
    names.add(VERCEL_PROVIDERS[lower] ? lower : entry.name);
  }
  return [...names].sort();
}
