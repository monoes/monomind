// End-to-end wiring tests for tests/eval/ab/run.mjs with a fake agent CLI
// (findings 5, 6, 7, 9, 10): unknown-usage cap charging, resume + no-overwrite,
// clean checker env + throwaway HOME, one HOME per run, and full wiring
// (seeding, isolated turn env, second-brain telemetry, injectionUse, cleanup).
// Spends $0 and never calls a real LLM or touches the real $HOME.
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
// @ts-expect-error plain .mjs helper without type declarations
import { runAb } from './run.mjs';

const AB = dirname(fileURLToPath(import.meta.url));
const API_KEY_VAR = ['ANTHROPIC', 'API', 'KEY'].join('_');
const OAUTH_TOKEN_VAR = ['CLAUDE', 'CODE', 'OAUTH', 'TOKEN'].join('_');
const GH_VAR = ['GH', 'TOKEN'].join('_');

const tempDirs: string[] = [];
const mkTmp = (prefix: string) => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(d);
  return d;
};

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

/** Write a fake monomind CLI script that logs every call and emulates agent exec. */
function makeFakeCli(dir: string, logFile: string, modeFile: string): string {
  const cli = join(dir, 'fake-cli.mjs');
  writeFileSync(
    cli,
    `#!/usr/bin/env node
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const argv = process.argv.slice(2);
const logFile = ${JSON.stringify(logFile)};
const modeFile = ${JSON.stringify(modeFile)};
const mode = existsSync(modeFile) ? JSON.parse(readFileSync(modeFile, 'utf8')) : {};
const log = (rec) => appendFileSync(logFile, JSON.stringify(rec) + '\\n');

if (argv[0] === '--version') {
  console.log('2.36.0');
  process.exit(0);
}
if (argv[0] === 'init') {
  mkdirSync(join(process.cwd(), '.monomind'), { recursive: true });
  writeFileSync(
    join(process.cwd(), '.mcp.json'),
    JSON.stringify({ mcpServers: { monomind: { command: 'npx', args: ['--package=@monoes/monomindcli@2.36.0'] } } }),
  );
  log({ cmd: 'init', cwd: process.cwd(), home: process.env.HOME, xdgData: process.env.XDG_DATA_HOME });
  process.exit(0);
}
if (argv[0] === 'doc' && argv[1] === 'ingest') {
  log({ cmd: 'doc-ingest', seedDir: argv[2], cwd: process.cwd(), home: process.env.HOME });
  process.exit(0);
}
if (argv[0] === 'agent' && argv[1] === 'exec') {
  const opt = (k) => (argv.includes(k) ? argv[argv.indexOf(k) + 1] : null);
  const ws = opt('--cwd');
  const budget = Number(opt('--budget-usd'));
  const envFlags = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--env') {
      const [k, ...rest] = argv[i + 1].split('=');
      envFlags[k] = rest.join('=');
    }
  }
  const markerPath = join(process.env.HOME, 'run-marker.txt');
  const sawPriorMarker = existsSync(markerPath);
  writeFileSync(markerPath, ws);

  log({
    cmd: 'agent-exec',
    ws,
    budget,
    home: process.env.HOME,
    xdgData: process.env.XDG_DATA_HOME,
    sawPriorMarker,
    hasApiKey: Boolean(process.env[${JSON.stringify(API_KEY_VAR)}]),
    baseUrl: process.env.ANTHROPIC_BASE_URL ?? null,
    claudeCfg: envFlags.CLAUDE_CONFIG_DIR ?? null,
    coreExists: existsSync(join(ws, '.monomind', 'memory', 'core.md')),
    claudeMdExists: existsSync(join(ws, 'CLAUDE.md')),
  });

  if (mode.crash) {
    process.exit(137);
  }

  // Write solution + second-brain telemetry + transcript in CLAUDE_CONFIG_DIR.
  writeFileSync(join(ws, 'answer.txt'), '42\\n');
  mkdirSync(join(ws, '.monomind', 'metrics'), { recursive: true });
  writeFileSync(
    join(ws, '.monomind', 'metrics', 'second-brain.jsonl'),
    JSON.stringify({ ts: 1, arm: 'on', injected: true, tokens: 120, hits: 1, method: 'keyword', corpus: 'second-brain' }) + '\\n',
  );
  if (envFlags.CLAUDE_CONFIG_DIR) {
    const enc = ws.replace(/[^A-Za-z0-9]/g, '-');
    const proj = join(envFlags.CLAUDE_CONFIG_DIR, 'projects', enc);
    mkdirSync(proj, { recursive: true });
    writeFileSync(
      join(proj, 'sess.jsonl'),
      [
        JSON.stringify({ type: 'user', message: { content: 'fix it' } }),
        JSON.stringify({
          type: 'attachment',
          attachment: {
            type: 'hook_success',
            hookEvent: 'UserPromptSubmit',
            content: '[SECOND BRAIN] 1 relevant excerpt(s):\\n  • [policies/p.md · project file] — Use token SECRET_RULE_99',
          },
        }),
        JSON.stringify({
          type: 'assistant',
          message: { content: [{ type: 'text', text: 'Using SECRET_RULE_99 per policies/p.md.' }] },
        }),
      ].join('\\n') + '\\n',
    );
  }

  const cost = mode.costUsd ?? 0.1;
  console.log(JSON.stringify({ v: 1, type: 'result', subtype: 'success', input_tokens: 100, output_tokens: 20, cache_read_tokens: 500, cost_usd: cost, stop_reason: 'end_turn' }));
  console.log(JSON.stringify({ v: 1, type: 'done', exit_code: 0 }));
  process.exit(0);
}
process.exit(0);
`,
  );
  chmodSync(cli, 0o755);
  return cli;
}

/** Create a self-contained mini fixture, tasks dir, overlay, and arms file. */
function makeMiniSuite(root: string, checkEnvDumpFile: string) {
  const fixture = join(root, 'fixture');
  const overlay = join(root, 'overlay');
  const tasksDir = join(root, 'tasks');
  mkdirSync(fixture, { recursive: true });
  mkdirSync(overlay, { recursive: true });
  mkdirSync(tasksDir, { recursive: true });
  writeFileSync(join(fixture, 'answer.txt'), '0\n');
  writeFileSync(
    join(overlay, 'check.mjs'),
    `import { appendFileSync, readFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(checkEnvDumpFile)}, JSON.stringify({
  HOME: process.env.HOME,
  API_KEY: process.env[${JSON.stringify(API_KEY_VAR)}] ?? null,
  OAUTH: process.env[${JSON.stringify(OAUTH_TOKEN_VAR)}] ?? null,
  GH_TOKEN: process.env[${JSON.stringify(GH_VAR)}] ?? null,
  CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR ?? null,
}) + '\\n');
if (readFileSync('answer.txt', 'utf8').trim() !== '42') process.exit(1);
`,
  );

  for (const id of ['t1', 't2']) {
    writeFileSync(
      join(tasksDir, `${id}.json`),
      JSON.stringify({
        id,
        fixture,
        prompt: `Solve ${id}`,
        memory: {
          documents: [{ path: 'policies/p.md', content: '# Policy\nUse SECRET_RULE_99.\n' }],
          core: '- Use SECRET_RULE_99.\n',
          claudemd: '## Policy\nUse SECRET_RULE_99.\n',
        },
        check: { command: [process.execPath, 'check.mjs'], overlay, timeoutS: 30 },
        maxTurns: 5,
        timeoutS: 60,
      }),
    );
  }

  const armsFile = join(root, 'arms.json');
  writeFileSync(
    armsFile,
    JSON.stringify({
      arms: {
        docs: {
          settings: 'project',
          setup: [['init', '--full', '--yes']],
          memoryMode: 'documents',
          dashboard: false,
          env: { ENABLE_CLAUDEAI_MCP_SERVERS: 'false' },
          assume: { inputTokens: 50000, outputTokens: 2000 },
        },
        core: {
          settings: 'project',
          setup: [],
          memoryMode: 'core',
          env: { ENABLE_CLAUDEAI_MCP_SERVERS: 'false' },
          assume: { inputTokens: 50000, outputTokens: 2000 },
        },
      },
    }),
  );
  return { tasksDir, armsFile };
}

describe('run.mjs end-to-end wiring with fake agent (findings 5, 6, 7, 9, 10)', () => {
  it('wires seeding, per-run HOME, isolated turn/checker env, telemetry, and injectionUse', async () => {
    const dir = mkTmp('mm-ab-wire-');
    const logFile = join(dir, 'cli.jsonl');
    const modeFile = join(dir, 'mode.json');
    const checkDump = join(dir, 'check-env.jsonl');
    const outFile = join(dir, 'report.json');
    const cli = makeFakeCli(dir, logFile, modeFile);
    const { tasksDir, armsFile } = makeMiniSuite(dir, checkDump);

    const parentEnv = {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: '/real/never-touch-home',
      [API_KEY_VAR]: 'dummy-api-val',
      [GH_VAR]: 'dummy-gh-val',
      ANTHROPIC_BASE_URL: 'https://leaked.invalid',
    };

    const report = await runAb({
      execute: true,
      tasksDir,
      armsFile,
      armIds: ['docs', 'core'],
      reps: 1,
      seed: 1,
      runtime: 'claude',
      model: 'claude-sonnet-5-6',
      maxUsd: 5,
      runCapOverride: 0.5,
      outFile,
      cli,
      parentEnv,
      skipWarmup: true,
    });

    expect(report.runs).toHaveLength(4);
    expect(report.runs.every((r: any) => r.status === 'done' && r.success)).toBe(true);
    expect(report.spentUsd).toBeCloseTo(0.4);
    const pair = report.paired.pairs['docs->core'] ?? report.paired.pairs['core->docs'];
    expect(pair?.n).toBe(2);

    // Telemetry + injectionUse captured BEFORE .monomind / CLAUDE_CONFIG_DIR cleanup.
    for (const r of report.runs) {
      expect(r.secondBrain).toMatchObject({ prompts: 1, injectedCount: 1, tokens: 120 });
      expect(r.injectionUse).toMatchObject({ sessions: 1, injected: 1, used: 1, useRate: 1 });
    }

    // Verify fake CLI observations: seeding, isolated env, unique HOME per run.
    const calls = readFileSync(logFile, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    const ingests = calls.filter((c) => c.cmd === 'doc-ingest');
    expect(ingests).toHaveLength(2);
    for (const ing of ingests) {
      // Seed dir must be external (never inside ws).
      expect(ing.seedDir.startsWith(ing.cwd)).toBe(false);
    }
    const execs = calls.filter((c) => c.cmd === 'agent-exec');
    expect(execs).toHaveLength(4);
    // Finding 9: every run gets its own unique HOME and XDG_DATA_HOME, never seeing prior markers.
    expect(new Set(execs.map((e) => e.home)).size).toBe(4);
    expect(new Set(execs.map((e) => e.xdgData)).size).toBe(4);
    for (const e of execs) {
      expect(e.sawPriorMarker).toBe(false);
      expect(e.home).not.toBe(parentEnv.HOME);
      expect(e.hasApiKey).toBe(true);
      expect(e.baseUrl).toBeNull();
    }
    // Core arm seeded .monomind/memory/core.md.
    expect(execs.filter((e) => e.coreExists)).toHaveLength(2);

    // Finding 7: checker ran with clean env and throwaway HOME (no credentials, no real HOME).
    const checks = readFileSync(checkDump, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    expect(checks).toHaveLength(4);
    const turnHomes = new Set(execs.map((e) => e.home));
    for (const c of checks) {
      expect(c.HOME).not.toBe(parentEnv.HOME);
      expect(turnHomes.has(c.HOME)).toBe(false);
      expect(c.API_KEY).toBeNull();
      expect(c.OAUTH).toBeNull();
      expect(c.GH_TOKEN).toBeNull();
      expect(c.CLAUDE_CONFIG_DIR).toBeNull();
    }
  });

  it('charges the run cap (not the estimate) on timeout/crash with unknown usage (finding 5)', async () => {
    const dir = mkTmp('mm-ab-cap-');
    const logFile = join(dir, 'cli.jsonl');
    const modeFile = join(dir, 'mode.json');
    const checkDump = join(dir, 'check-env.jsonl');
    writeFileSync(modeFile, JSON.stringify({ crash: true }));
    const cli = makeFakeCli(dir, logFile, modeFile);
    const { tasksDir, armsFile } = makeMiniSuite(dir, checkDump);

    const report = await runAb({
      execute: true,
      tasksDir,
      armsFile,
      armIds: ['core'],
      reps: 1,
      seed: 1,
      runtime: 'claude',
      model: 'claude-sonnet-5-6',
      maxUsd: 0.5,
      runCapOverride: 0.4,
      cli,
      parentEnv: { PATH: process.env.PATH ?? '/usr/bin:/bin', [API_KEY_VAR]: 'k' },
      skipWarmup: true,
    });

    // Run 1 crashes with unknown cost -> charged full cap $0.40 (not $0.18 estimate).
    // Remaining $0.10 < $0.18 estimate -> run 2 is skipped for budget.
    expect(report.runs[0].costKnown).toBe(false);
    expect(report.runs[0].costUsd).toBeNull();
    expect(report.runs[0].chargedUsd).toBeCloseTo(0.4);
    expect(report.spentUsd).toBeCloseTo(0.4);
    expect(report.runs[1].status).toBe('skipped');
    expect(report.runs[1].reason).toBe('budget');
    expect(report.stoppedForBudget).toBe(true);
  });

  it('resumes from an existing report preserving spentUsd and never overwrites on dry-run or mismatch (finding 6)', async () => {
    const dir = mkTmp('mm-ab-resume-');
    const logFile = join(dir, 'cli.jsonl');
    const modeFile = join(dir, 'mode.json');
    const checkDump = join(dir, 'check-env.jsonl');
    const outFile = join(dir, 'report.json');
    writeFileSync(modeFile, JSON.stringify({ costUsd: 0.25 }));
    const cli = makeFakeCli(dir, logFile, modeFile);
    const { tasksDir, armsFile } = makeMiniSuite(dir, checkDump);
    const parentEnv = { PATH: process.env.PATH ?? '/usr/bin:/bin', [API_KEY_VAR]: 'k' };

    // First run capped at $0.45: completes 1 of 2 runs ($0.25 spent), skips 2nd ($0.25 + $0.18 <= 0.45 actually fits! So use maxUsd 0.40).
    const first = await runAb({
      execute: true,
      tasksDir,
      armsFile,
      armIds: ['core'],
      reps: 1,
      seed: 1,
      runtime: 'claude',
      model: 'claude-sonnet-5-6',
      maxUsd: 0.4,
      runCapOverride: 0.4,
      outFile,
      cli,
      parentEnv,
      skipWarmup: true,
    });
    expect(first.runs.filter((r: any) => r.status === 'done')).toHaveLength(1);
    expect(first.runs.filter((r: any) => r.status === 'skipped')).toHaveLength(1);
    expect(first.spentUsd).toBeCloseTo(0.25);

    const savedBeforeDry = readFileSync(outFile, 'utf8');
    // Dry-run CLI with --out pointing at existing report must REFUSE to overwrite.
    const dry = spawnSync(
      process.execPath,
      [
        join(AB, 'run.mjs'),
        '--tasks',
        tasksDir,
        '--arms-file',
        armsFile,
        '--arms',
        'core',
        '--reps',
        '1',
        '--out',
        outFile,
      ],
      { encoding: 'utf8' },
    );
    expect(dry.status).not.toBe(0);
    expect(readFileSync(outFile, 'utf8')).toBe(savedBeforeDry);

    // Execute with a different model must REFUSE to overwrite.
    await expect(
      runAb({
        execute: true,
        tasksDir,
        armsFile,
        armIds: ['core'],
        reps: 1,
        seed: 1,
        runtime: 'claude',
        model: 'claude-haiku-5-5',
        maxUsd: 2,
        outFile,
        cli,
        parentEnv,
        skipWarmup: true,
      }),
    ).rejects.toThrow(/refusing to overwrite|does not match/i);
    expect(readFileSync(outFile, 'utf8')).toBe(savedBeforeDry);

    // Resume with raised cap ($1.00): skips the already-done run, preserves $0.25 prior spend, finishes run 2.
    const resumed = await runAb({
      execute: true,
      tasksDir,
      armsFile,
      armIds: ['core'],
      reps: 1,
      seed: 1,
      runtime: 'claude',
      model: 'claude-sonnet-5-6',
      maxUsd: 1.0,
      runCapOverride: 0.4,
      outFile,
      cli,
      parentEnv,
      skipWarmup: true,
    });
    expect(resumed.runs.every((r: any) => r.status === 'done')).toBe(true);
    expect(resumed.spentUsd).toBeCloseTo(0.5);
    const execs = readFileSync(logFile, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l))
      .filter((c) => c.cmd === 'agent-exec');
    // Only 2 total agent-exec calls across both invocations (never re-ran the first task).
    expect(execs).toHaveLength(2);
    expect(existsSync(outFile)).toBe(true);
  });
});
