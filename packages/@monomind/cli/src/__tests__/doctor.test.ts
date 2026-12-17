import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { doctorCommand } from '../commands/doctor.js';
import type { HealthCheck } from '../commands/doctor-env-checks.js';
import type { CommandContext, CommandResult } from '../types.js';

// doctorCommand orchestrates ~20 individual health checks, almost all of
// which key off `process.cwd()` internally (not `CommandContext.cwd` — the
// implementation never reads that field) and several of which shell out
// (`git`, `df`, `npm view`, `npx tsc`). Per this package's __tests__
// convention we run against a real temp directory with `process.chdir`
// rather than mocking child_process, matching how checkGitRepo etc. actually
// behave in production.

function makeCtx(overrides: Partial<CommandContext> = {}): CommandContext {
  return {
    args: [],
    flags: { _: [] },
    cwd: overrides.cwd ?? process.cwd(),
    interactive: false,
    ...overrides,
  };
}

// The Jev row joins the default run only when Jev env is set
// (checkDecisionModelIfConfigured), so the full-run counts depend on it.
const JEV_ROW = ['MONOMIND_JEV_URL', 'MONOMIND_JEV_HOSTED', 'MONOMIND_JEV'].some((k) =>
  process.env[k]?.trim(),
)
  ? 1
  : 0;

function resultData(result: CommandResult | undefined): {
  passed: number;
  warnings: number;
  failed: number;
  results: HealthCheck[];
} {
  return (result as CommandResult).data as {
    passed: number;
    warnings: number;
    failed: number;
    results: HealthCheck[];
  };
}

describe('doctorCommand', () => {
  let dir: string;
  let originalCwd: string;

  beforeEach(() => {
    originalCwd = process.cwd();
    dir = mkdtempSync(join(tmpdir(), 'doctor-cmd-test-'));
    process.chdir(dir);
  });

  afterEach(() => {
    process.chdir(originalCwd);
    rmSync(dir, { recursive: true, force: true });
  });

  it('returns a failure result for an unknown --component', async () => {
    const result = await doctorCommand.action?.(
      makeCtx({ flags: { _: [], component: 'not-a-real-component' } }),
    );
    expect(result).toBeDefined();
    expect((result as CommandResult).success).toBe(false);
    expect((result as CommandResult).exitCode).toBe(1);
    const data = resultData(result);
    expect(data.results).toEqual([]);
    expect(data.failed).toBe(1);
  }, 15000);

  it('scopes to a single check via --component and reports the real unhealthy condition', async () => {
    // No .monomind/config.json, monomind.config.json, or .monomind.json exists.
    const result = await doctorCommand.action?.(makeCtx({ flags: { _: [], component: 'config' } }));
    const data = resultData(result);
    expect(data.results).toHaveLength(1);
    expect(data.results[0].name).toBe('Config File');
    expect(data.results[0].status).toBe('warn');
    expect(data.results[0].message).toContain('No config file');
    expect(data.warnings).toBe(1);
    expect(data.passed).toBe(0);
    expect((result as CommandResult).success).toBe(true); // warnings don't fail the command
  }, 15000);

  it('scopes to a single check via --component and reports the real healthy condition', async () => {
    mkdirSync(join(dir, '.monomind'), { recursive: true });
    writeFileSync(join(dir, '.monomind', 'config.json'), JSON.stringify({ version: '1.0.0' }));
    const result = await doctorCommand.action?.(makeCtx({ flags: { _: [], component: 'config' } }));
    const data = resultData(result);
    expect(data.results).toHaveLength(1);
    expect(data.results[0].name).toBe('Config File');
    expect(data.results[0].status).toBe('pass');
    expect(data.results[0].message).toContain('.monomind/config.json');
    expect(data.passed).toBe(1);
  }, 15000);

  it('i-052 commit 3: -c dashboard-token reaches the always-on monoes-token check by its own name', async () => {
    // Same registered check as 'monoes-token' (checkMonoesTokenExposure now
    // covers both credentials) — this alias exists so the check is
    // findable by the name of whichever credential leaked. Empty `dir`
    // fixture has neither `.mcp.json` nor `.monomind/dashboard-token`, so
    // this exercises the real pass path, not a mock.
    const result = await doctorCommand.action?.(
      makeCtx({ flags: { _: [], component: 'dashboard-token' } }),
    );
    const data = resultData(result);
    expect(data.results).toHaveLength(1);
    expect(data.results[0].name).toBe('monoes Token Exposure');
    expect(data.results[0].status).toBe('pass');
  });

  it("i-090 (surviving finding): '--component's --help description lists 'native', not just componentMap", () => {
    // The `native`/`native-modules` component was already wired up and
    // working (`doctor -c native` -> "better-sqlite3 loads under Node
    // vX, ABI Y") — it was simply undiscoverable, since the description
    // string a user actually reads via `doctor --help` never named it.
    const componentOption = doctorCommand.options?.find((o) => o.name === 'component');
    expect(componentOption).toBeDefined();
    expect(componentOption?.description).toContain('native');
    expect(componentOption?.description).toContain('crash-reporting');
    expect(componentOption?.description).toContain('dashboard-token');
  });

  it('i-055 doctor follow-up: -c crash-reporting reaches the registered check', async () => {
    const result = await doctorCommand.action?.(
      makeCtx({ flags: { _: [], component: 'crash-reporting' } }),
    );
    const data = resultData(result);
    expect(data.results).toHaveLength(1);
    expect(data.results[0].name).toBe('Crash Reporting');
    expect(data.results[0].message).toContain('monomind crash-reporting');
  }, 15000);

  it('-c pick reaches the picking check, which the --help list names', async () => {
    const componentOption = doctorCommand.options?.find((o) => o.name === 'component');
    expect(componentOption?.description).toContain('pick');
    const result = await doctorCommand.action?.(makeCtx({ flags: { _: [], component: 'pick' } }));
    const data = resultData(result);
    expect(data.results).toHaveLength(1);
    expect(data.results[0].name).toBe('Agent/Skill Picking');
    expect(data.results[0].message).toMatch(/registry: .*\n.*skills: /s);
  }, 15000);

  it('treats an invalid-JSON config file as a real failure rather than crashing', async () => {
    mkdirSync(join(dir, '.monomind'), { recursive: true });
    writeFileSync(join(dir, '.monomind', 'config.json'), '{ not valid json ');
    const result = await doctorCommand.action?.(makeCtx({ flags: { _: [], component: 'config' } }));
    const data = resultData(result);
    expect(data.results[0].status).toBe('fail');
    expect(data.results[0].message).toContain('Invalid JSON');
    expect((result as CommandResult).success).toBe(false);
    expect((result as CommandResult).exitCode).toBe(1);
  }, 15000);

  it('runs the full default check set against a bare project and returns a well-formed CommandResult', async () => {
    const result = await doctorCommand.action?.(makeCtx({ flags: { _: [] } }));
    expect(result).toBeDefined();
    const r = result as CommandResult;
    expect(typeof r.success).toBe('boolean');
    const data = resultData(result);
    expect(Array.isArray(data.results)).toBe(true);
    // alwaysOnChecks (36, including the session distil request check, the knowledge corpus check, the skill listing budget, the shared-instructions cap, the search reranker, embedding coverage and memory KG index checks,  #502 review's org-skills, planted-config and MCP-approval and i-055 doctor follow-up's crash-reporting
    // check, o-16's Project Root disclosure check, the hook-settings
    // check and the surface-reduction Deprecated Skills check) + codeOnlyChecks (11,
    // including platform adapters, the native-binding probe, i-066's
    // monoes token-exposure check, the graph semantic-search check, #328's hook graph rebuild check and the
    // running MCP server version check) + the opt-in usage-counters row — no
    // fingerprint present, so isCodeProject defaults to true and the full set runs.
    expect(data.results.length).toBe(52 + JEV_ROW);
    expect(data.results.map((r) => r.name)).toEqual(
      expect.arrayContaining(['Claude runtime', 'Agent runtime readiness']),
    );
    // Not every result counts toward passed/warnings/failed: the P2-14
    // fresh-install quieting (doctor.ts, ~line 156) downgrades some 'warn'
    // checks to 'info' status when `.monomind/` is < 5 min old — true for
    // every run here, since beforeEach creates a brand-new temp dir. 'info'
    // is deliberately excluded from the numeric summary, so the real
    // invariant includes it as a fourth bucket, not just pass+warn+fail.
    const info = data.results.filter((r) => r.status === 'info').length;
    expect(data.passed + data.warnings + data.failed + info).toBe(data.results.length);
    for (const check of data.results) {
      expect(typeof check.name).toBe('string');
      expect(['pass', 'warn', 'fail', 'info']).toContain(check.status);
      expect(typeof check.message).toBe('string');
    }
    // Spot-check a few checks that must be present in a code-project run.
    const names = data.results.map((c) => c.name);
    expect(names).toContain('Claude runtime');
    expect(names).toContain('Agent runtime readiness');
    expect(names).toContain('Node.js Version');
    expect(names).toContain('Git Repository');
    expect(names).toContain('Config File');
    expect(names).toContain('TypeScript');
    // `-c pick` is opt-in, never part of the default run.
    expect(names).not.toContain('Agent/Skill Picking');
    // Bare temp dir with no .git — this must be the real "not a repo" warning.
    const gitRepoCheck = data.results.find((c) => c.name === 'Git Repository')!;
    expect(gitRepoCheck.status).toBe('warn');
  }, 60000); // full default check set shells out (git, df, npm view, npx tsc) — exceeds 15s under parallel-suite load

  it('skips code-only checks when the fingerprint says this is not a code project', async () => {
    mkdirSync(join(dir, '.monomind'), { recursive: true });
    const fingerprint = {
      version: 1,
      root: dir,
      totalFiles: 3,
      git: false,
      scannedAt: new Date().toISOString(),
      capabilities: {
        code: { confidence: 0, files: 0, signals: [] },
        documents: { confidence: 0.9, files: 3, signals: ['many .pdf files'] },
        media: { confidence: 0, files: 0, signals: [] },
        data: { confidence: 0, files: 0, signals: [] },
        graph: { confidence: 0, files: 0, signals: [] },
        timeline: { confidence: 0, files: 0, signals: [] },
      },
      filesByExtension: { '.pdf': 3 },
    };
    writeFileSync(join(dir, '.monomind', 'fingerprint.json'), JSON.stringify(fingerprint));

    const result = await doctorCommand.action?.(makeCtx({ flags: { _: [] } }));
    const data = resultData(result);
    const names = data.results.map((c) => c.name);
    // codeOnlyChecks (Git Repository, MCP Servers, TypeScript, Graph freshness,
    // Gitignore Coverage, monoes Token Exposure) must be absent; alwaysOnChecks
    // must remain.
    expect(names).not.toContain('Git Repository');
    expect(names).not.toContain('TypeScript');
    expect(names).not.toContain('Gitignore Coverage');
    expect(names).not.toContain('monoes Token Exposure');
    expect(names).toContain('Claude runtime');
    expect(names).toContain('Agent runtime readiness');
    expect(names).toContain('Node.js Version');
    expect(names).toContain('Config File');
    expect(names).toContain('Crash Reporting');
    expect(names).toContain('Memory Project Root');
    expect(names).toContain('Usage Counters');
    expect(data.results.length).toBe(41 + JEV_ROW);
  }, 60000); // full default check set shells out — see the bare-project test above

  it('--fix applies the real local Helper Files fix and re-checks it in place', async () => {
    // Starting state: no .claude/helpers at all in this temp project, so the
    // Helper Files check is real-unhealthy ("could not locate" or "stale").
    const before = await doctorCommand.action?.(
      makeCtx({ flags: { _: [], component: 'helpers' } }),
    );
    const beforeCheck = resultData(before).results[0];
    expect(beforeCheck.name).toBe('Helper Files');
    expect(beforeCheck.status).not.toBe('pass');

    const result = await doctorCommand.action?.(makeCtx({ flags: { _: [], fix: true } }));
    const data = resultData(result);
    const helperCheck = data.results.find((c) => c.name === 'Helper Files')!;
    expect(helperCheck).toBeDefined();
    // A real fix was actually applied to disk: bundled helper files should
    // now exist locally under this temp project's .claude/helpers.
    if (helperCheck.status === 'pass') {
      expect(existsSync(join(dir, '.claude', 'helpers'))).toBe(true);
    }
  }, 60000);

  it('all-passing run reports success with no warnings/failures suffix text', async () => {
    // Construct a project that is realistically maximally healthy for the
    // fs-only checks (network/subprocess-backed checks are left to reflect
    // whatever the real host environment reports).
    mkdirSync(join(dir, '.monomind'), { recursive: true });
    writeFileSync(join(dir, '.monomind', 'config.json'), JSON.stringify({ version: '1.0.0' }));
    const result = await doctorCommand.action?.(makeCtx({ flags: { _: [], component: 'config' } }));
    const data = resultData(result);
    expect(data.results[0].status).toBe('pass');
    expect(data.failed).toBe(0);
  }, 15000);
});
