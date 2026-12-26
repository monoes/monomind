import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { orgCommand } from '../commands/org.js';
import { createAction, detectDefaultOrgRuntime } from '../commands/org-observe-config.js';
import { destructiveFlagErrors } from '../destructive-flags.js';
import { AGENT_CONTEXT_ENV_MARKERS } from '../orgrt/agent-context.js';
import { setOrgSignatureEnforcement } from '../orgrt/org-signature.js';
import { roleRunSpec } from '../orgrt/role-run-spec.js';
import { resolveModel } from '../orgrt/session-prompt.js';
import { buildFromTemplate, ORG_TEMPLATES } from '../orgrt/templates.js';
import { ORG_DIR, type OrgDef, OrgDefSchema } from '../orgrt/types.js';
import { checklistFindings } from '../orgrt/validate-checklist.js';
import { CommandParser } from '../parser.js';
import { isBlockedModel } from '../shared/model-guard.js';
import type { CommandContext } from '../types.js';
import * as optionalDeps from '../utils/optional-deps.js';
import { mkdtempSync } from './tmp-track.js';

let cwd: string;
let fakeHome: string;
let fakeBin: string;

function makeBin(name: string): void {
  const full = join(fakeBin, name);
  writeFileSync(full, '#!/bin/sh\nexit 0\n', 'utf8');
  chmodSync(full, 0o755);
}

const ctx = (args: string[], flags: Record<string, unknown> = {}): CommandContext =>
  ({ args, flags: { _: [], ...flags }, cwd, interactive: false }) as CommandContext;

const logged = (): string =>
  (console.log as unknown as { mock: { calls: unknown[][] } }).mock.calls.flat().join('\n');

const readOrg = (name: string): OrgDef =>
  JSON.parse(readFileSync(join(cwd, ORG_DIR, `${name}.json`), 'utf8')) as OrgDef;

beforeEach(() => {
  setOrgSignatureEnforcement(false);
  for (const k of AGENT_CONTEXT_ENV_MARKERS) vi.stubEnv(k, undefined);
  cwd = mkdtempSync(join(tmpdir(), 'org-create-rt-cwd-'));
  fakeHome = mkdtempSync(join(tmpdir(), 'org-create-rt-home-'));
  fakeBin = mkdtempSync(join(tmpdir(), 'org-create-rt-bin-'));
  vi.stubEnv('HOME', fakeHome);
  vi.stubEnv('XDG_CONFIG_HOME', join(fakeHome, '.config'));
  vi.stubEnv('XDG_DATA_HOME', join(fakeHome, '.local', 'share'));
  vi.stubEnv('MONOMIND_ORGRT_OPERATOR_DIR', join(fakeHome, '.monomind', 'op'));
  vi.stubEnv('PATH', fakeBin);
  vi.stubEnv('MONOMIND_RUNTIME', undefined);
  vi.stubEnv('MONOMIND_CLAUDE_PATH', undefined);
  vi.stubEnv('CODEX_CLI_BIN', undefined);
  vi.stubEnv('ANTIGRAVITY_CLI_BIN', undefined);
  vi.stubEnv('OPENCODE_BIN', undefined);
  vi.stubEnv('GROK_CLI_BIN', undefined);
  vi.spyOn(optionalDeps, 'optionalDependencyPresent').mockReturnValue(false);
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('buildFromTemplate with runtime option', () => {
  it('sets runtime on every role, omits Claude model pins, and sets budget_tokens for unpriced runtimes', () => {
    for (const templateName of Object.keys(ORG_TEMPLATES)) {
      const def = buildFromTemplate(templateName, `codex-${templateName}`, undefined, {
        runtime: 'codex',
      })!;
      expect(def).not.toBeNull();
      for (const role of def.roles) {
        expect(role.runtime).toBe('codex');
        expect(role.adapter_config?.model).toBeUndefined();
        expect(role.budget_usd).toBeUndefined();
        expect(role.budget_tokens).toBeGreaterThan(0);
      }
      const { errors, warnings } = checklistFindings(def);
      expect(errors, templateName).toEqual([]);
      expect(
        warnings.filter((w) => /#4 |#5 |#8 /.test(w)),
        templateName,
      ).toEqual([]);
    }
  });

  it('keeps explicit budget_usd for priced non-Claude runtimes and omits Claude model pins', () => {
    const def = buildFromTemplate('dev-team', 'oc-dev', undefined, { runtime: 'opencode' })!;
    for (const role of def.roles) {
      expect(role.runtime).toBe('opencode');
      expect(role.adapter_config?.model).toBeUndefined();
      expect(role.budget_usd).toBeGreaterThan(0);
    }
    const { errors } = checklistFindings(def);
    expect(errors).toEqual([]);
  });

  it('never writes blocked models for any template or runtime', () => {
    for (const rt of ['claude', 'codex', 'antigravity', 'opencode'] as const) {
      for (const templateName of Object.keys(ORG_TEMPLATES)) {
        const def = buildFromTemplate(templateName, `t-${rt}`, undefined, { runtime: rt })!;
        for (const role of def.roles) {
          if (role.adapter_config?.model) {
            expect(isBlockedModel(role.adapter_config.model)).toBe(false);
          }
        }
      }
    }
  });
});

describe('org create --runtime', () => {
  it('writes every role with --runtime codex, explicit budget_tokens, and no Claude model pin', async () => {
    const res = await createAction(
      ctx(['my-dev'], { template: 'dev-team', runtime: 'codex', yes: true }),
      'my-dev',
    );
    expect(res.success).toBe(true);
    const def = readOrg('my-dev');
    for (const role of def.roles) {
      expect(role.runtime).toBe('codex');
      expect(role.adapter_config?.model).toBeUndefined();
      expect(role.budget_usd).toBeUndefined();
      expect(role.budget_tokens).toBeGreaterThan(0);
    }
  });

  it('resolves runtime aliases like agy -> antigravity', async () => {
    const res = await createAction(
      ctx(['my-agy'], { template: 'content-team', runtime: 'agy', yes: true }),
      'my-agy',
    );
    expect(res.success).toBe(true);
    const def = readOrg('my-agy');
    for (const role of def.roles) {
      expect(role.runtime).toBe('antigravity');
      expect(role.adapter_config?.model).toBeUndefined();
      expect(role.budget_usd).toBeUndefined();
      expect(role.budget_tokens).toBeGreaterThan(0);
    }
  });

  it('rejects an unknown --runtime id without writing a file', async () => {
    const res = await createAction(
      ctx(['bad-rt'], { template: 'content-team', runtime: 'not-a-runtime', yes: true }),
      'bad-rt',
    );
    expect(res.success).toBe(false);
    expect(existsSync(join(cwd, ORG_DIR, 'bad-rt.json'))).toBe(false);
    expect(logged()).toContain('Unknown runtime');
  });

  it('keeps default Claude behavior when claude is installed and --runtime is omitted', async () => {
    makeBin('claude');
    makeBin('codex');
    const res = await createAction(
      ctx(['default-claude'], { template: 'content-team', yes: true }),
      'default-claude',
    );
    expect(res.success).toBe(true);
    const def = readOrg('default-claude');
    for (const role of def.roles) {
      expect(role.runtime).toBeUndefined();
      expect(role.budget_usd).toBeGreaterThan(0);
    }
  });

  it('auto-selects an installed runtime when claude is absent and announces which one was chosen', async () => {
    makeBin('codex');
    const res = await createAction(
      ctx(['auto-codex'], { template: 'content-team', yes: true }),
      'auto-codex',
    );
    expect(res.success).toBe(true);
    const def = readOrg('auto-codex');
    for (const role of def.roles) {
      expect(role.runtime).toBe('codex');
      expect(role.adapter_config?.model).toBeUndefined();
      expect(role.budget_usd).toBeUndefined();
      expect(role.budget_tokens).toBeGreaterThan(0);
    }
    expect(logged()).toMatch(/codex/i);
    expect(logged()).toMatch(/chosen|using installed runtime|selected/i);
  });

  it('treats MONOMIND_CLAUDE_PATH as installed Claude even when another runtime is on PATH', async () => {
    const customClaude = join(fakeHome, 'custom-bin', 'claude');
    mkdirSync(join(fakeHome, 'custom-bin'), { recursive: true });
    writeFileSync(customClaude, '#!/bin/sh\nexit 0\n', 'utf8');
    chmodSync(customClaude, 0o755);
    vi.stubEnv('MONOMIND_CLAUDE_PATH', customClaude);
    makeBin('opencode');

    const res = await createAction(
      ctx(['configured-claude'], { template: 'content-team', yes: true }),
      'configured-claude',
    );
    expect(res.success).toBe(true);
    const def = readOrg('configured-claude');
    for (const role of def.roles) {
      expect(role.runtime).toBeUndefined();
    }
  });

  it('treats config claude.path as installed Claude even when another runtime is on PATH', () => {
    const customClaude = join(fakeHome, 'custom-cfg-claude');
    writeFileSync(customClaude, '#!/bin/sh\nexit 0\n', 'utf8');
    chmodSync(customClaude, 0o755);
    const mmDir = join(fakeHome, '.monomind');
    mkdirSync(mmDir, { recursive: true, mode: 0o700 });
    chmodSync(fakeHome, 0o700);
    writeFileSync(join(mmDir, 'config.json'), JSON.stringify({ claude: { path: customClaude } }), {
      mode: 0o600,
    });
    makeBin('opencode');

    expect(detectDefaultOrgRuntime(process.env, cwd)).toEqual({
      runtime: undefined,
      autoSelected: false,
    });
  });

  it('treats the bundled Claude Agent SDK as installed Claude when no claude binary is on PATH', () => {
    vi.spyOn(optionalDeps, 'optionalDependencyPresent').mockReturnValue(true);
    makeBin('codex');
    expect(detectDefaultOrgRuntime(process.env, cwd)).toEqual({
      runtime: undefined,
      autoSelected: false,
    });
  });

  it('warns with install/login hint when --runtime names a runtime that is not installed, while still succeeding', async () => {
    const res = await createAction(
      ctx(['uninstalled-codex'], { template: 'content-team', runtime: 'codex', yes: true }),
      'uninstalled-codex',
    );
    expect(res.success).toBe(true);
    expect(existsSync(join(cwd, ORG_DIR, 'uninstalled-codex.json'))).toBe(true);
    expect(logged()).toMatch(/not installed|does not appear to be installed/i);
    expect(logged()).toContain('@openai/codex');
  });

  it('prints "runtime default" (never a claude-* model) for runtimes that do not accept Claude models', async () => {
    makeBin('grok');
    const res = await createAction(
      ctx(['grok-org'], { template: 'content-team', runtime: 'grok', yes: true }),
      'grok-org',
    );
    expect(res.success).toBe(true);
    expect(logged()).toContain('runtime default');
    expect(logged()).not.toMatch(/claude-/i);
  });

  it('does not default non-Claude CLI runtimes to a claude-* model in resolveModel/roleRunSpec', () => {
    const noClaudeDefaultRuntimes = [
      'grok',
      'qwen',
      'qwen-rpc',
      'crush',
      'copilot',
      'pi',
      'pi-rpc',
      'hermes',
      'cline',
      'aider',
      'dsh',
      'kilo',
      'acp',
    ] as const;
    for (const rt of noClaudeDefaultRuntimes) {
      const def = OrgDefSchema.parse({
        name: `o-${rt}`,
        roles: [{ id: 'boss', type: 'boss', reports_to: null, runtime: rt }],
      });
      expect(resolveModel(def.roles[0], rt), rt).toBeUndefined();
      expect(roleRunSpec(def, def.roles[0]).model, rt).toBeUndefined();
      // Explicit model is always passed unchanged
      const explicitDef = OrgDefSchema.parse({
        name: `o-${rt}-pinned`,
        roles: [
          {
            id: 'boss',
            type: 'boss',
            reports_to: null,
            runtime: rt,
            adapter_config: { model: 'custom/my-model' },
          },
        ],
      });
      expect(resolveModel(explicitDef.roles[0], rt), `${rt} explicit`).toBe('custom/my-model');
      expect(roleRunSpec(explicitDef, explicitDef.roles[0]).model, `${rt} explicit`).toBe(
        'custom/my-model',
      );
    }
  });

  it('is accepted by strict-flag checking on org create', () => {
    const createCmd = orgCommand.subcommands?.find((c) => c.name === 'create')!;
    const parser = new CommandParser({ allowUnknownFlags: true });
    parser.registerCommand(orgCommand);
    const parsed = parser.parse([
      'org',
      'create',
      'my-dev',
      '--template',
      'dev-team',
      '--runtime',
      'codex',
      '--yes',
    ]);
    const errors = destructiveFlagErrors(
      [orgCommand, createCmd],
      parsed.flags,
      parsed.positional,
      parser.getGlobalOptions(),
    );
    expect(errors).toEqual([]);
  });
});
