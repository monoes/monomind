// packages/@monomind/cli/__tests__/orgrt/egress-proxy-presets.test.ts
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { validateAction } from '../../src/commands/org-observe.js';
import {
  domainMatchesPattern,
  EGRESS_PRESETS,
  egressPolicyFindings,
  gitForgePresetDomains,
  providerPresetDomains,
  resolveRoleEgressAllowlist,
} from '../../src/orgrt/egress-proxy-presets.js';
import { describeOrgAuthority } from '../../src/orgrt/org-sign-review.js';
import { signOrgDef, verifyOrgDef } from '../../src/orgrt/org-signature.js';
import { ORG_DIR, OrgDefSchema } from '../../src/orgrt/types.js';
import { mkdtempSync } from '../../src/__tests__/tmp-track.js';

const baseOrg = (roleOverrides: Record<string, unknown> = {}) => ({
  name: 'demo',
  goal: 'ship cleanly',
  autonomy: { level: 'full' },
  roles: [
    {
      id: 'boss',
      title: 'Boss',
      type: 'boss',
      responsibilities: ['Write self-contained task briefs.'],
      adapter_config: { model: 'claude-opus-5-5' },
      budget_usd: 2,
      ...roleOverrides,
    },
  ],
});

describe('policy.network schema and operator signing', () => {
  it('parses policy.network.allowDomains and presets in OrgDefSchema', () => {
    const def = OrgDefSchema.parse(
      baseOrg({
        policy: {
          network: {
            allowDomains: ['api.example.com', '*.internal.test'],
            presets: ['provider', 'npm'],
          },
        },
      }),
    );
    expect(def.roles[0].policy?.network).toEqual({
      allowDomains: ['api.example.com', '*.internal.test'],
      presets: ['provider', 'npm'],
    });
  });

  it('rejects unknown keys inside policy.network', () => {
    expect(() =>
      OrgDefSchema.parse(
        baseOrg({
          policy: {
            network: { allowDomains: ['example.com'], unknownKey: true },
          },
        }),
      ),
    ).toThrow();
  });

  it('covers policy.network.allowDomains in the org signature and review output', () => {
    const root = mkdtempSync(join(tmpdir(), 'egress-sig-root-'));
    const opDir = mkdtempSync(join(tmpdir(), 'egress-sig-op-'));
    const raw = baseOrg({
      policy: {
        network: {
          allowDomains: ['api.anthropic.com'],
        },
      },
    });
    signOrgDef(root, 'demo', raw, { dir: opDir });
    expect(verifyOrgDef(root, 'demo', raw, { dir: opDir })).toEqual({ ok: true });

    const tampered = baseOrg({
      policy: {
        network: {
          allowDomains: ['api.anthropic.com', 'evil.example'],
        },
      },
    });
    const check = verifyOrgDef(root, 'demo', tampered, { dir: opDir });
    expect(check.ok).toBe(false);
    if (!check.ok) expect(check.reason).toBe('changed');

    const review = describeOrgAuthority(raw).join('\n');
    expect(review).toContain('policy.network');
    expect(review).toContain('api.anthropic.com');
  });
});

describe('domainMatchesPattern', () => {
  it('matches exact hosts case-insensitively and ignores trailing FQDN dot', () => {
    expect(domainMatchesPattern('api.github.com', 'api.github.com')).toBe(true);
    expect(domainMatchesPattern('api.github.com', 'API.GITHUB.COM.')).toBe(true);
    expect(domainMatchesPattern('api.github.com', 'sub.api.github.com')).toBe(false);
    expect(domainMatchesPattern('api.github.com', 'evilapi.github.com')).toBe(false);
  });

  it('matches wildcard subdomains without matching lookalike siblings', () => {
    expect(domainMatchesPattern('*.githubusercontent.com', 'raw.githubusercontent.com')).toBe(true);
    expect(domainMatchesPattern('*.githubusercontent.com', 'a.b.githubusercontent.com')).toBe(true);
    expect(domainMatchesPattern('*.githubusercontent.com', 'evilgithubusercontent.com')).toBe(false);
    expect(domainMatchesPattern('*.githubusercontent.com', 'githubusercontent.com')).toBe(false);
  });

  it('supports wildcard "*" and explicit host:port rules', () => {
    expect(domainMatchesPattern('*', 'anything.example')).toBe(true);
    expect(domainMatchesPattern('127.0.0.1:8080', '127.0.0.1', 8080)).toBe(true);
    expect(domainMatchesPattern('127.0.0.1:8080', '127.0.0.1', 9090)).toBe(false);
  });

  it('rejects malformed hosts or patterns', () => {
    expect(domainMatchesPattern('example.com', '')).toBe(false);
    expect(domainMatchesPattern('', 'example.com')).toBe(false);
    expect(domainMatchesPattern('https://example.com', 'example.com')).toBe(false);
    expect(domainMatchesPattern('*example.com', 'sub.example.com')).toBe(false);
  });
});

describe('egress presets and allowlist resolution', () => {
  it('exposes npm, pypi and git-forge presets', () => {
    expect(EGRESS_PRESETS.npm).toContain('registry.npmjs.org');
    expect(EGRESS_PRESETS.pypi).toContain('pypi.org');
    expect(EGRESS_PRESETS.pypi).toContain('files.pythonhosted.org');
    expect(EGRESS_PRESETS['git-forge']).toContain('github.com');
    expect(EGRESS_PRESETS['git-forge']).toContain('gitlab.com');
  });

  it('adds detected git origin host for git-forge preset (https and ssh forms)', () => {
    expect(
      gitForgePresetDomains('/repo', () => 'https://git.corp.example/org/proj.git'),
    ).toContain('git.corp.example');
    expect(
      gitForgePresetDomains('/repo', () => 'git@code.internal.test:team/app.git'),
    ).toContain('code.internal.test');
  });

  it('does not carry an ssh remote port into the forge allowlist', () => {
    const out = gitForgePresetDomains('/repo', () => 'ssh://git@git.corp.example:2222/org/p.git');
    expect(out).toContain('git.corp.example');
    expect(out).not.toContain('git.corp.example:2222');
  });

  it('resolves provider preset domains per runtime, vendor and baseUrl', () => {
    const def = OrgDefSchema.parse(baseOrg());
    expect(providerPresetDomains(def.roles[0], def)).toContain('api.anthropic.com');

    const openaiOrg = OrgDefSchema.parse(
      baseOrg({
        runtime: 'vercel',
        provider: { kind: 'vercel-api-key', vendor: 'openai', apiKeyEnv: 'OPENAI_API_KEY' },
      }),
    );
    expect(providerPresetDomains(openaiOrg.roles[0], openaiOrg)).toContain('api.openai.com');

    const customOrg = OrgDefSchema.parse(
      baseOrg({
        provider: { kind: 'base-url', baseUrl: 'https://llm.private.example:8443/v1' },
      }),
    );
    expect(providerPresetDomains(customOrg.roles[0], customOrg)).toContain(
      'llm.private.example:8443',
    );
  });

  it('stays disabled (open egress) when policy.network is absent', () => {
    const def = OrgDefSchema.parse(baseOrg());
    expect(resolveRoleEgressAllowlist(def.roles[0], def)).toEqual({
      enabled: false,
      allowDomains: [],
    });
  });

  it('enables deny-all when allowDomains is an empty array', () => {
    const def = OrgDefSchema.parse(baseOrg({ policy: { network: { allowDomains: [] } } }));
    expect(resolveRoleEgressAllowlist(def.roles[0], def)).toEqual({
      enabled: true,
      allowDomains: [],
    });
  });

  it('expands presets and merges with explicit allowDomains', () => {
    const def = OrgDefSchema.parse(
      baseOrg({
        policy: {
          network: {
            allowDomains: ['docs.example.com'],
            presets: ['provider', 'npm', 'pypi'],
          },
        },
      }),
    );
    const resolved = resolveRoleEgressAllowlist(def.roles[0], def);
    expect(resolved.enabled).toBe(true);
    expect(resolved.allowDomains).toContain('docs.example.com');
    expect(resolved.allowDomains).toContain('api.anthropic.com');
    expect(resolved.allowDomains).toContain('registry.npmjs.org');
    expect(resolved.allowDomains).toContain('pypi.org');
  });

  it('expands preset:<name> shorthand inside allowDomains', () => {
    const def = OrgDefSchema.parse(
      baseOrg({
        policy: {
          network: {
            allowDomains: ['preset:npm', 'preset:git-forge', 'custom.example'],
          },
        },
      }),
    );
    const resolved = resolveRoleEgressAllowlist(def.roles[0], def);
    expect(resolved.enabled).toBe(true);
    expect(resolved.allowDomains).toContain('registry.npmjs.org');
    expect(resolved.allowDomains).toContain('github.com');
    expect(resolved.allowDomains).toContain('custom.example');
  });
});

describe('org validate open-egress warnings', () => {
  it('warns on malformed allowDomains entries and errors on unknown preset:<name>', () => {
    const bad = OrgDefSchema.parse(
      baseOrg({
        policy: {
          network: {
            allowDomains: ['https://api.github.com', 'preset:unknown'],
          },
        },
      }),
    );
    const f = egressPolicyFindings(bad);
    expect(f.warnings.some((w) => w.includes('https://api.github.com'))).toBe(true);
    expect(f.errors.some((e) => e.includes('unknown policy.network preset'))).toBe(true);
  });

  it('warns on roles with no policy.network or wildcard "*" allowDomains', () => {
    const openDef = OrgDefSchema.parse(baseOrg());
    const f1 = egressPolicyFindings(openDef);
    expect(f1.errors).toEqual([]);
    expect(f1.warnings.some((w) => w.includes('boss') && /open.*egress/i.test(w))).toBe(true);

    const starDef = OrgDefSchema.parse(baseOrg({ policy: { network: { allowDomains: ['*'] } } }));
    const f2 = egressPolicyFindings(starDef);
    expect(f2.warnings.some((w) => w.includes('boss') && /open.*egress/i.test(w))).toBe(true);
  });

  it('does not warn when every agent role sets a restricted allowDomains or presets', () => {
    const restricted = OrgDefSchema.parse({
      name: 'demo',
      autonomy: { level: 'full' },
      roles: [
        {
          id: 'boss',
          title: 'Boss',
          type: 'boss',
          policy: { network: { allowDomains: ['api.anthropic.com'] } },
        },
        {
          id: 'hook',
          title: 'Hook',
          kind: 'endpoint',
          reports_to: 'boss',
          endpoint: { url: 'https://hooks.example.com/notify' },
        },
      ],
    });
    const f = egressPolicyFindings(restricted);
    expect(f.errors).toEqual([]);
    expect(f.warnings).toEqual([]);
  });

  it('surfaces open-egress warning through `org validate` without failing validation', async () => {
    const root = mkdtempSync(join(tmpdir(), 'egress-validate-'));
    mkdirSync(join(root, ORG_DIR), { recursive: true });
    writeFileSync(join(root, ORG_DIR, 'demo.json'), JSON.stringify(baseOrg()));

    const lines: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((s: string) => void lines.push(String(s)));
    try {
      const res = await validateAction({
        args: ['demo'],
        flags: { _: [] },
        cwd: root,
        interactive: false,
      } as never);
      expect(res.success).toBe(true);
    } finally {
      spy.mockRestore();
    }
    expect(lines.join('\n')).toMatch(/open network egress.*boss/i);
  });
});
