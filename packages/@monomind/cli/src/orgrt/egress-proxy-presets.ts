// packages/@monomind/cli/src/orgrt/egress-proxy-presets.ts
/**
 * Domain presets, pattern matching, allowlist resolution, and `org validate`
 * findings for per-role `policy.network.allowDomains` / `policy.network.presets`.
 */

import { execFileSync } from 'node:child_process';
import { effectiveRoleRuntime } from './runner-specs.js';
import { isSessionlessRole } from './sessionless-roles.js';
import type { NetworkPolicyPreset, OrgDef, OrgRole, ProviderConfig } from './types.js';
import { VERCEL_PROVIDERS } from './vercel-providers.js';

export const EGRESS_PRESETS: Record<Exclude<NetworkPolicyPreset, 'provider'>, readonly string[]> = {
  npm: ['registry.npmjs.org', '*.npmjs.org', 'registry.yarnpkg.com'],
  pypi: ['pypi.org', 'files.pythonhosted.org', 'pypi.python.org'],
  'git-forge': [
    'github.com',
    'api.github.com',
    '*.githubusercontent.com',
    'gitlab.com',
    'bitbucket.org',
  ],
};

const VENDOR_HOSTS: Record<string, readonly string[]> = {
  anthropic: ['api.anthropic.com'],
  openai: ['api.openai.com'],
  google: ['generativelanguage.googleapis.com'],
  xai: ['api.x.ai'],
  deepseek: ['api.deepseek.com'],
  glm: ['api.z.ai', 'open.bigmodel.cn'],
  mistral: ['api.mistral.ai'],
  groq: ['api.groq.com'],
  together: ['api.together.xyz'],
  fireworks: ['api.fireworks.ai'],
  cohere: ['api.cohere.com', 'api.cohere.ai'],
  perplexity: ['api.perplexity.ai'],
  alibaba: ['dashscope.aliyuncs.com', 'dashscope-intl.aliyuncs.com'],
  openrouter: ['openrouter.ai'],
  ollama: ['localhost', '127.0.0.1'],
};

const RUNTIME_HOSTS: Record<string, readonly string[]> = {
  claude: ['api.anthropic.com', 'claude.ai', 'console.anthropic.com'],
  codex: ['api.openai.com', 'chatgpt.com', 'auth.openai.com'],
  antigravity: ['*.googleapis.com', '*.google.com'],
  copilot: ['api.githubcopilot.com', 'api.github.com', 'github.com'],
  grok: ['api.x.ai'],
  qwen: ['dashscope.aliyuncs.com', 'dashscope-intl.aliyuncs.com'],
  'qwen-rpc': ['dashscope.aliyuncs.com', 'dashscope-intl.aliyuncs.com'],
  kimicode: ['api.moonshot.ai', 'api.moonshot.cn'],
};

const uniq = (xs: readonly string[]): string[] => [...new Set(xs.filter(Boolean))];

/** Extract `host` or `host:port` (when a non-default port is explicit) from an HTTP(S) URL. */
export function hostPatternFromUrl(rawUrl: string | undefined): string | undefined {
  if (!rawUrl) return undefined;
  try {
    const u = new URL(rawUrl);
    if (!u.hostname) return undefined;
    const host = u.hostname
      .toLowerCase()
      .replace(/^\[|\]$/g, '')
      .replace(/\.$/, '');
    if (!host) return undefined;
    return u.port ? `${host}:${u.port}` : host;
  } catch {
    return undefined;
  }
}

/** Extract hostname from an HTTPS or SCP-style git remote URL (`git@host:org/repo.git`). */
export function hostFromGitRemote(remoteUrl: string | undefined): string | undefined {
  if (!remoteUrl) return undefined;
  const trimmed = remoteUrl.trim();
  if (!trimmed) return undefined;
  if (trimmed.includes('://')) return hostPatternFromUrl(trimmed);
  const scp = /^[^@\s/]+@([^:\s/]+):/.exec(trimmed);
  if (scp?.[1]) return scp[1].toLowerCase().replace(/\.$/, '');
  return undefined;
}

function readGitOriginUrl(cwd: string): string | undefined {
  try {
    const out = execFileSync('git', ['remote', 'get-url', 'origin'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3_000,
    });
    return out.trim() || undefined;
  } catch {
    return undefined;
  }
}

/** Resolve domains for the `git-forge` preset, including the repo's `origin` remote host if any. */
export function gitForgePresetDomains(
  cwd?: string,
  readOrigin: (dir: string) => string | undefined = readGitOriginUrl,
): string[] {
  const out = [...EGRESS_PRESETS['git-forge']];
  if (cwd) {
    const origin = readOrigin(cwd);
    let detected = hostFromGitRemote(origin);
    // An ssh:// remote's port is not the forge's HTTPS port.
    if (detected && !/^\s*https?:/i.test(origin ?? '')) detected = detected.replace(/:\d+$/, '');
    if (detected) out.push(detected);
  }
  return uniq(out);
}

/** Resolve API domains for the role's configured model provider and runtime. */
export function providerPresetDomains(
  role: Pick<OrgRole, 'runtime' | 'provider'>,
  def?: Pick<OrgDef, 'runtime'>,
  resolvedProvider?: ProviderConfig,
): string[] {
  const out: string[] = [];
  const cfg = resolvedProvider ?? role.provider;
  const runtime = effectiveRoleRuntime(role.runtime, def?.runtime, cfg?.kind);

  const customHost = hostPatternFromUrl(cfg?.baseUrl);
  if (customHost) out.push(customHost);

  if (cfg?.vendor) {
    const vh = VENDOR_HOSTS[cfg.vendor];
    if (vh) out.push(...vh);
    const defaultUrlHost = hostPatternFromUrl(VERCEL_PROVIDERS[cfg.vendor]?.defaultBaseUrl);
    if (defaultUrlHost) out.push(defaultUrlHost);
  }

  switch (cfg?.kind) {
    case 'bedrock':
      out.push('*.amazonaws.com');
      break;
    case 'vertex':
      out.push('*.googleapis.com', 'oauth2.googleapis.com');
      break;
    case 'gemini':
      out.push('generativelanguage.googleapis.com');
      break;
    case 'openai':
    case 'codex':
      out.push('api.openai.com', 'chatgpt.com', 'auth.openai.com');
      break;
    case 'antigravity':
      out.push('*.googleapis.com', '*.google.com');
      break;
    case 'api-key':
    case 'subscription':
      out.push(...RUNTIME_HOSTS.claude);
      break;
    default:
      break;
  }

  if (out.length === 0) {
    const rh = RUNTIME_HOSTS[runtime];
    if (rh) out.push(...rh);
  }
  return uniq(out);
}

const INVALID_CHARS_RE = /[\s/@\\]/;

/** Normalize a hostname: lowercase, trim, strip IPv6 brackets and trailing FQDN dot. */
export function normalizeHost(raw: string): string | null {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || INVALID_CHARS_RE.test(trimmed)) return null;
  const unwrapped =
    trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed.slice(1, -1) : trimmed;
  const noDot = unwrapped.endsWith('.') ? unwrapped.slice(0, -1) : unwrapped;
  if (!noDot || noDot.startsWith('.') || noDot.includes('..')) return null;
  return noDot;
}

/** Parse a pattern entry into `{ hostPattern, port? }`, or null if malformed. */
export function parseDomainPattern(
  rawPattern: string,
): { hostPattern: string; port?: number } | null {
  const trimmed = rawPattern.trim().toLowerCase();
  if (!trimmed || INVALID_CHARS_RE.test(trimmed)) return null;
  if (trimmed === '*') return { hostPattern: '*' };

  let hostPart = trimmed;
  let port: number | undefined;
  if (trimmed.startsWith('[')) {
    const close = trimmed.indexOf(']');
    if (close === -1) return null;
    hostPart = trimmed.slice(1, close);
    const tail = trimmed.slice(close + 1);
    if (tail) {
      if (!tail.startsWith(':')) return null;
      const p = Number(tail.slice(1));
      if (!Number.isInteger(p) || p < 1 || p > 65535) return null;
      port = p;
    }
  } else {
    const firstColon = trimmed.indexOf(':');
    const lastColon = trimmed.lastIndexOf(':');
    if (firstColon !== -1 && firstColon === lastColon) {
      hostPart = trimmed.slice(0, lastColon);
      const p = Number(trimmed.slice(lastColon + 1));
      if (!Number.isInteger(p) || p < 1 || p > 65535) return null;
      port = p;
    }
  }

  if (hostPart.endsWith('.')) hostPart = hostPart.slice(0, -1);
  if (!hostPart) return null;
  if (hostPart.includes('*')) {
    // Only leading `*.domain` wildcard is valid; reject `*foo.com` or `a.*.com`.
    if (!hostPart.startsWith('*.') || hostPart.slice(2).includes('*')) return null;
    const base = hostPart.slice(2);
    if (!base || base.startsWith('.') || base.includes('..')) return null;
    return { hostPattern: hostPart, port };
  }
  if (hostPart.startsWith('.') || hostPart.includes('..')) return null;
  return { hostPattern: hostPart, port };
}

/** Exact host match, `*.domain` subdomain match, `host:port`, or `'*'`. */
export function domainMatchesPattern(pattern: string, rawHost: string, port?: number): boolean {
  const host = normalizeHost(rawHost);
  if (!host) return false;
  const parsed = parseDomainPattern(pattern);
  if (!parsed) return false;
  if (parsed.port !== undefined && port !== undefined && parsed.port !== port) return false;
  if (parsed.port !== undefined && port === undefined) return false;
  if (parsed.hostPattern === '*') return true;
  if (parsed.hostPattern.startsWith('*.')) {
    const base = parsed.hostPattern.slice(2);
    return host.endsWith(`.${base}`);
  }
  return host === parsed.hostPattern;
}

/** The same patterns without ports, for the Claude SDK sandbox, which rejects them. */
export function sandboxDomains(patterns: readonly string[]): string[] {
  return uniq(patterns.map((p) => parseDomainPattern(p)?.hostPattern ?? ''));
}

export interface ResolvedEgressAllowlist {
  /** True only when the role explicitly configured `policy.network.allowDomains` or `presets`. */
  enabled: boolean;
  allowDomains: string[];
}

/** Resolve the effective domain allowlist for a role, expanding any named presets. */
export function resolveRoleEgressAllowlist(
  role: Pick<OrgRole, 'runtime' | 'provider' | 'policy'>,
  def?: Pick<OrgDef, 'runtime'>,
  opts: {
    resolvedProvider?: ProviderConfig;
    cwd?: string;
    readOrigin?: (dir: string) => string | undefined;
  } = {},
): ResolvedEgressAllowlist {
  const net = role.policy?.network;
  if (!net || (net.allowDomains === undefined && net.presets === undefined)) {
    return { enabled: false, allowDomains: [] };
  }
  const expanded: string[] = [];
  const expandPreset = (name: NetworkPolicyPreset): void => {
    if (name === 'provider') {
      expanded.push(...providerPresetDomains(role, def, opts.resolvedProvider));
    } else if (name === 'git-forge') {
      expanded.push(...gitForgePresetDomains(opts.cwd, opts.readOrigin));
    } else {
      expanded.push(...EGRESS_PRESETS[name]);
    }
  };
  for (const preset of net.presets ?? []) expandPreset(preset);
  for (const entry of net.allowDomains ?? []) {
    if (entry.startsWith('preset:')) {
      const p = entry.slice('preset:'.length) as NetworkPolicyPreset;
      if (p === 'provider' || p === 'npm' || p === 'pypi' || p === 'git-forge') {
        expandPreset(p);
        continue;
      }
    }
    expanded.push(entry);
  }
  return { enabled: true, allowDomains: uniq(expanded) };
}

/** `org validate` findings for role network egress configuration.
 *  Default remains open in this change, so open-egress roles produce a warning
 *  rather than an error. */
export function egressPolicyFindings(def: OrgDef): { warnings: string[]; errors: string[] } {
  const warnings: string[] = [];
  const errors: string[] = [];
  const openRoles: string[] = [];

  for (const role of def.roles) {
    if (isSessionlessRole(role)) continue;
    const net = role.policy?.network;
    if (!net || (net.allowDomains === undefined && net.presets === undefined)) {
      openRoles.push(role.id);
      continue;
    }
    const domains = net.allowDomains ?? [];
    if (domains.some((d) => d.trim() === '*')) {
      openRoles.push(`${role.id} (allowDomains includes "*")`);
    }
    for (const d of domains) {
      if (d.startsWith('preset:')) {
        const p = d.slice('preset:'.length);
        if (!['provider', 'npm', 'pypi', 'git-forge'].includes(p)) {
          errors.push(
            `role "${role.id}": unknown policy.network preset "${p}" — expected provider, npm, pypi, or git-forge`,
          );
        }
        continue;
      }
      if (!parseDomainPattern(d)) {
        warnings.push(
          `role "${role.id}": policy.network.allowDomains entry "${d}" is not a valid host pattern (use e.g. "api.github.com" or "*.npmjs.org", without scheme/path)`,
        );
      }
    }
  }

  if (openRoles.length > 0) {
    warnings.push(
      `open network egress (default) on role(s): ${openRoles.join(', ')} — set policy.network.allowDomains (and optional presets: ["provider", "npm", "pypi", "git-forge"]) to restrict outbound hosts, then run \`monomind org sign ${def.name}\``,
    );
  }
  return { warnings, errors };
}
