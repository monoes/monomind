import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const confirmAnswer = vi.hoisted(() => ({ value: false }));
vi.mock('../prompt.js', () => ({
  confirm: async () => confirmAnswer.value,
}));

import { orgCommand } from '../commands/org.js';
import { estimateRatePer1M, printCostEstimate, printDryRun } from '../commands/org-run-preview.js';
import { ensureOrgSignedForRun } from '../commands/org-sign.js';
import { destructiveFlagErrors } from '../destructive-flags.js';
import { writeSampleOrg } from '../init/write-sample-org.js';
import { AGENT_CONTEXT_ENV_MARKERS } from '../orgrt/agent-context.js';
import { setOrgSignatureEnforcement, signOrgDef } from '../orgrt/org-signature.js';
import { ORG_DIR, projectOrgsDir } from '../orgrt/types.js';
import { CommandParser } from '../parser.js';
import type { CommandContext } from '../types.js';
import { mkdtempSync } from './tmp-track.js';

let cwd: string;
let fakeHome: string;
let stdoutChunks: string[];

const logged = (): string =>
  (console.log as unknown as { mock: { calls: unknown[][] } }).mock.calls
    .map((args) => args.map(String).join(' '))
    .join('\n');

const stripAnsi = (s: string): string => s.replace(/\x1b\[[0-9;]*m/g, '');

beforeEach(() => {
  setOrgSignatureEnforcement(true);
  for (const k of AGENT_CONTEXT_ENV_MARKERS) vi.stubEnv(k, undefined);
  cwd = mkdtempSync(join(tmpdir(), 'org-dry-run-cwd-'));
  fakeHome = mkdtempSync(join(tmpdir(), 'org-dry-run-home-'));
  vi.stubEnv('HOME', fakeHome);
  vi.stubEnv('XDG_CONFIG_HOME', join(fakeHome, '.config'));
  vi.stubEnv('XDG_DATA_HOME', join(fakeHome, '.local', 'share'));
  vi.stubEnv('MONOMIND_ORGRT_OPERATOR_DIR', join(fakeHome, '.monomind', 'op'));
  confirmAnswer.value = false;
  stdoutChunks = [];
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
    stdoutChunks.push(Buffer.isBuffer(chunk) ? chunk.toString() : String(chunk));
    return true;
  }) as typeof process.stdout.write);
});

afterEach(() => {
  setOrgSignatureEnforcement(false);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('org run --dry-run preflight', () => {
  it('prints a short preflight (< 35 lines) for sample-team without full system prompts', async () => {
    writeSampleOrg(cwd);
    const orgsDir = projectOrgsDir(cwd);
    const res = await printDryRun(cwd, orgsDir, 'sample-team', undefined);
    expect(res.success).toBe(true);

    const text = stripAnsi(logged());
    const lines = text.split('\n');
    expect(lines.length).toBeLessThan(35);
    expect(text).toContain('Signature:');
    expect(text).toContain('unsigned');
    expect(text).toContain('Validation:');
    expect(text).toContain('editor-in-chief');
    expect(text).toContain('claude');
    expect(text).toContain('Estimated cost:');
    expect(text).toContain('Approvals');
    expect(text).toContain('org_complete');
    expect(text).toContain('--prompts');
    expect(text).not.toContain('## Communication protocol');
  });

  it('omits org_complete from gated approvals when auto-approved by role policy or --auto-approve', async () => {
    writeSampleOrg(cwd);
    const orgsDir = projectOrgsDir(cwd);
    const res = await printDryRun(cwd, orgsDir, 'sample-team', undefined, {
      format: 'json',
      autoApprove: ['org_complete'],
    });
    expect(res.success).toBe(true);
    const payload = JSON.parse(stdoutChunks.join('')) as {
      roles: Array<{ id: string; approvals: { gated: string[]; auto_approve: string[] } }>;
    };
    const boss = payload.roles.find((r) => r.id === 'editor-in-chief')!;
    expect(boss.approvals.gated).not.toContain('org_complete');
    expect(boss.approvals.auto_approve).toContain('org_complete');
  });

  it('shows "runtime default" (never claude-*) in dry-run preview for runtimes without a Claude default', async () => {
    mkdirSync(join(cwd, ORG_DIR), { recursive: true });
    writeFileSync(
      join(cwd, ORG_DIR, 'grok-team.json'),
      JSON.stringify({
        name: 'grok-team',
        goal: 'test grok',
        roles: [{ id: 'lead', type: 'boss', reports_to: null, runtime: 'grok' }],
      }),
    );
    const res = await printDryRun(cwd, projectOrgsDir(cwd), 'grok-team', undefined);
    expect(res.success).toBe(true);
    const text = stripAnsi(logged());
    expect(text).toContain('runtime default');
    expect(text).not.toMatch(/claude-/i);
  });

  it('reports signed status after signing and includes full prompts when --prompts is set', async () => {
    writeSampleOrg(cwd);
    const orgsDir = projectOrgsDir(cwd);
    const raw = JSON.parse(
      (await import('node:fs')).readFileSync(join(orgsDir, 'sample-team.json'), 'utf8'),
    );
    signOrgDef(cwd, 'sample-team', raw);

    const res = await printDryRun(cwd, orgsDir, 'sample-team', undefined, { prompts: true });
    expect(res.success).toBe(true);
    const text = stripAnsi(logged());
    expect(text).toContain('Signature: signed');
    expect(text).toContain('## Communication protocol');
  });

  it('emits structured JSON when --format json is passed', async () => {
    writeSampleOrg(cwd);
    const orgsDir = projectOrgsDir(cwd);
    const res = await printDryRun(cwd, orgsDir, 'sample-team', undefined, { format: 'json' });
    expect(res.success).toBe(true);
    const payload = JSON.parse(stdoutChunks.join('')) as {
      v: number;
      org: string;
      signature: { status: string };
      warnings: string[];
      errors: string[];
      roles: Array<{
        id: string;
        runtime: string;
        model: string | null;
        approvals: { gated: string[]; auto_approve: string[]; denied: string[] };
      }>;
      estimated_cost_usd: number;
      prompts?: Record<string, string>;
    };
    expect(payload.v).toBe(1);
    expect(payload.org).toBe('sample-team');
    expect(payload.signature.status).toBe('unsigned');
    // Open-egress warning is preserved truthfully on sample-team
    expect(payload.warnings).toHaveLength(1);
    expect(payload.warnings[0]).toContain('open network egress');
    expect(payload.errors).toEqual([]);
    expect(payload.roles).toHaveLength(3);
    expect(payload.roles[0].runtime).toBe('claude');
    expect(payload.roles[0].approvals.gated).toContain('org_complete');
    expect(payload.roles[1].approvals.gated).not.toContain('org_complete');
    expect(typeof payload.estimated_cost_usd).toBe('number');
    expect(payload.prompts).toBeUndefined();
  });

  it('accepts --prompts alongside --dry-run in strict flag validation', () => {
    const runCmd = orgCommand.subcommands?.find((c) => c.name === 'run')!;
    const parser = new CommandParser({ allowUnknownFlags: true });
    parser.registerCommand(orgCommand);
    const parsed = parser.parse(['org', 'run', 'sample-team', '--dry-run', '--prompts']);
    const errors = destructiveFlagErrors(
      [orgCommand, runCmd],
      parsed.flags,
      parsed.positional,
      parser.getGlobalOptions(),
    );
    expect(errors).toEqual([]);
  });
});

describe('plain-English wording cleanup', () => {
  it('cost estimate uses plain English instead of "stale rates: no live provider pricing lookup"', async () => {
    writeSampleOrg(cwd);
    const orgsDir = projectOrgsDir(cwd);
    await printCostEstimate(orgsDir, 'sample-team', undefined, true);
    const text = stripAnsi(logged());
    expect(text).not.toContain('stale rates');
    expect(text).not.toContain('no live provider pricing lookup');
    expect(text).toContain('~/.monomind/rates.json');
  });

  it('uses the 12 $/1M preview rate for gemini-3.1-pro', () => {
    expect(estimateRatePer1M('gemini-3.1-pro')).toBe(12);
  });

  it('interactive unsigned prompt uses plain English without leaking issue #502', async () => {
    mkdirSync(join(cwd, ORG_DIR), { recursive: true });
    writeFileSync(
      join(cwd, ORG_DIR, 'demo.json'),
      JSON.stringify({
        name: 'demo',
        goal: 'g',
        roles: [{ id: 'boss', type: 'boss', reports_to: null }],
      }),
    );
    const ctx = { args: ['demo'], flags: { _: [] }, cwd, interactive: true } as CommandContext;
    await ensureOrgSignedForRun(ctx, 'demo');
    const text = stripAnsi(logged());
    expect(text).not.toContain('#502');
    expect(text).not.toContain('signed since');
  });
});
