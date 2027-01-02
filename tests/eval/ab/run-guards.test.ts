// Tests for Review 2 Findings 1 & 2 on tests/eval/ab/run.mjs:
//   1. Refuse --execute for mem-on unless delivery is semantic, printing exact download command
//   2. Failed, quota-limited, and budget-squeezed turns are marked as such, excluded from results
//      (summary + paired), and retried on resume with their spend still counted
// Spends $0, never calls a real LLM, and never touches the real $HOME.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
// @ts-expect-error plain .mjs helper without type declarations
import { runAb } from './run.mjs';

const API_KEY_VAR = ['ANTHROPIC', 'API', 'KEY'].join('_');
const DOWNLOAD_CMD = 'node packages/@monomind/cli/bin/cli.js download-embeddings';
const baseEnv = { PATH: process.env.PATH ?? '/usr/bin:/bin', [API_KEY_VAR]: 'dummy-key' };

const tempDirs: string[] = [];
const mkTmp = (prefix: string) => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(d);
  return d;
};

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function makeFakeCli(dir: string, logFile: string, modeFile: string): string {
  const cli = join(dir, 'fake-cli.mjs');
  writeFileSync(
    cli,
    `#!/usr/bin/env node
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const argv = process.argv.slice(2);
const mode = existsSync(${JSON.stringify(modeFile)}) ? JSON.parse(readFileSync(${JSON.stringify(modeFile)}, 'utf8')) : {};
const log = (rec) => appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(rec) + '\\n');

if (argv[0] === '--version') { console.log('2.38.0'); process.exit(0); }
if (argv[0] === 'init') {
  mkdirSync(join(process.cwd(), '.monomind'), { recursive: true });
  writeFileSync(join(process.cwd(), '.mcp.json'), JSON.stringify({ mcpServers: { monomind: { command: 'npx', args: ['--package=@monoes/monomindcli@2.38.0'] } } }));
  process.exit(0);
}
if (argv[0] === 'doc' && argv[1] === 'ingest') process.exit(0);
if (argv[0] === 'agent' && argv[1] === 'exec') {
  const opt = (k) => (argv.includes(k) ? argv[argv.indexOf(k) + 1] : null);
  const ws = opt('--cwd');
  const budget = Number(opt('--budget-usd'));
  const isCore = existsSync(join(ws, '.monomind', 'memory', 'core.md'));
  log({ cmd: 'agent-exec', ws, budget, isCore });

  if (mode.kind === 'quota' || (mode.kind === 'quota-on-core' && isCore)) {
    console.log(JSON.stringify({ v: 1, type: 'error', code: 'quota', fatal: true, message: "You've hit your usage limit" }));
    console.log(JSON.stringify({ v: 1, type: 'done', exit_code: 1 }));
    process.exit(1);
  }
  if (mode.kind === 'budget-when-squeezed' && budget < (mode.fullCap ?? 0.4) - 1e-6) {
    console.log(JSON.stringify({ v: 1, type: 'usage', input_tokens: 500, output_tokens: 50, cost_usd: budget }));
    console.log(JSON.stringify({ v: 1, type: 'error', code: 'budget', fatal: true, message: 'spend cap exceeded' }));
    console.log(JSON.stringify({ v: 1, type: 'done', exit_code: 1 }));
    process.exit(1);
  }
  if (mode.kind === 'max-turns') {
    console.log(JSON.stringify({ v: 1, type: 'error', code: 'runner-error', fatal: false, message: 'turn failed (error_max_turns)' }));
    console.log(JSON.stringify({ v: 1, type: 'result', subtype: 'error', is_error: true, input_tokens: 200, output_tokens: 40, cost_usd: mode.costUsd ?? 0.2, stop_reason: 'max_turns' }));
    console.log(JSON.stringify({ v: 1, type: 'done', exit_code: 1 }));
    process.exit(1);
  }
  writeFileSync(join(ws, 'answer.txt'), '42\\n');
  console.log(JSON.stringify({ v: 1, type: 'result', subtype: 'success', input_tokens: 100, output_tokens: 20, cost_usd: mode.costUsd ?? 0.1, stop_reason: 'end_turn' }));
  console.log(JSON.stringify({ v: 1, type: 'done', exit_code: 0 }));
  process.exit(0);
}
process.exit(0);
`,
  );
  chmodSync(cli, 0o755);
  return cli;
}

function makeSuite(root: string, taskIds = ['t1', 't2']) {
  const fixture = join(root, 'fixture');
  const overlay = join(root, 'overlay');
  const tasksDir = join(root, 'tasks');
  mkdirSync(fixture, { recursive: true });
  mkdirSync(overlay, { recursive: true });
  mkdirSync(tasksDir, { recursive: true });
  writeFileSync(join(fixture, 'answer.txt'), '0\n');
  writeFileSync(
    join(overlay, 'check.mjs'),
    `import { readFileSync } from 'node:fs';\nif (readFileSync('answer.txt', 'utf8').trim() !== '42') process.exit(1);\n`,
  );
  for (const id of taskIds) {
    writeFileSync(
      join(tasksDir, `${id}.json`),
      JSON.stringify({
        id,
        fixture,
        prompt: `Solve ${id}`,
        memory: {
          documents: [{ path: 'policies/p.md', content: '# Policy\nRule 42.\n' }],
          core: '- Rule 42.\n',
          claudemd: '## Policy\nRule 42.\n',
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
        plain: {
          settings: 'project',
          setup: [],
          memoryMode: 'none',
          env: { ENABLE_CLAUDEAI_MCP_SERVERS: 'false' },
          assume: { inputTokens: 50000, outputTokens: 2000 },
        },
        'mem-off': {
          settings: 'project',
          setup: [['init', '--full', '--yes']],
          memoryMode: 'documents',
          env: { ENABLE_CLAUDEAI_MCP_SERVERS: 'false', MONOMIND_SECOND_BRAIN: 'off' },
          assume: { inputTokens: 50000, outputTokens: 2000 },
        },
        'mem-on': {
          settings: 'project',
          setup: [['init', '--full', '--yes']],
          memoryMode: 'documents',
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

describe('Review 2 Finding 1: refuse --execute for mem-on unless semantic', () => {
  it('refuses --execute for mem-on before spending when embeddings are missing and prints exact download command', async () => {
    const dir = mkTmp('mm-ab-f1-missing-');
    const logFile = join(dir, 'cli.jsonl');
    const cli = makeFakeCli(dir, logFile, join(dir, 'mode.json'));
    const { tasksDir, armsFile } = makeSuite(dir, ['t1']);

    await expect(
      runAb({
        execute: true,
        tasksDir,
        armsFile,
        armIds: ['core', 'mem-on'],
        reps: 1,
        seed: 1,
        runtime: 'claude',
        model: 'claude-sonnet-5-6',
        maxUsd: 5,
        cli,
        parentEnv: baseEnv,
        skipWarmup: true,
        log: () => {},
        checkSemantic: () => ({
          ok: false,
          reason: 'local embedding model is not cached (missing model_quantized.onnx)',
        }),
      }),
    ).rejects.toThrow(new RegExp(`semantic[\\s\\S]*${DOWNLOAD_CMD.replace(/\//g, '\\/')}`, 'i'));
    expect(existsSync(logFile)).toBe(false);

    // Real preflight (no mock) also refuses when MONOMIND_NO_LOCAL_EMBEDDINGS=1 and includes --tier fast when set.
    await expect(
      runAb({
        execute: true,
        tasksDir,
        armsFile,
        armIds: ['mem-on'],
        reps: 1,
        seed: 1,
        runtime: 'claude',
        model: 'claude-sonnet-5-6',
        maxUsd: 5,
        cli,
        parentEnv: {
          ...baseEnv,
          MONOMIND_NO_LOCAL_EMBEDDINGS: '1',
          MONOMIND_EMBEDDING_TIER: 'fast',
        },
        skipWarmup: true,
        log: () => {},
      }),
    ).rejects.toThrow(new RegExp(`${DOWNLOAD_CMD.replace(/\//g, '\\/')} --tier fast`, 'i'));
    expect(existsSync(logFile)).toBe(false);
  });

  it('refuses --execute for mem-on when dashboard warms in keyword mode and prints exact download command', async () => {
    const dir = mkTmp('mm-ab-f1-kw-');
    const logFile = join(dir, 'cli.jsonl');
    const cli = makeFakeCli(dir, logFile, join(dir, 'mode.json'));
    const { tasksDir, armsFile } = makeSuite(dir, ['t1']);

    await expect(
      runAb({
        execute: true,
        tasksDir,
        armsFile,
        armIds: ['mem-on'],
        reps: 1,
        seed: 1,
        runtime: 'claude',
        model: 'claude-sonnet-5-6',
        maxUsd: 5,
        cli,
        parentEnv: baseEnv,
        skipWarmup: true,
        log: () => {},
        checkSemantic: () => ({ ok: true }),
        startDashboard: async () => ({
          port: 43210,
          pid: 0,
          url: 'http://127.0.0.1:43210',
          warmMethod: 'keyword',
          fallbackReason: 'model not on disk',
          stop: async () => {},
        }),
      }),
    ).rejects.toThrow(new RegExp(`keyword[\\s\\S]*${DOWNLOAD_CMD.replace(/\//g, '\\/')}`, 'i'));
    expect(existsSync(logFile)).toBe(false);
  });

  it('allows --execute for mem-on when semantic, allows mem-off alone, and allows dry-run without model', async () => {
    const dir = mkTmp('mm-ab-f1-ok-');
    const logFile = join(dir, 'cli.jsonl');
    const cli = makeFakeCli(dir, logFile, join(dir, 'mode.json'));
    const { tasksDir, armsFile } = makeSuite(dir, ['t1']);

    const dry = await runAb({
      execute: false,
      tasksDir,
      armsFile,
      armIds: ['mem-on'],
      reps: 1,
      seed: 1,
      cli,
      parentEnv: baseEnv,
      checkSemantic: () => ({ ok: false, reason: 'missing' }),
      log: () => {},
    });
    expect(dry.mode).toBe('dry-run');

    const memOffOnly = await runAb({
      execute: true,
      tasksDir,
      armsFile,
      armIds: ['mem-off'],
      reps: 1,
      seed: 1,
      runtime: 'claude',
      model: 'claude-sonnet-5-6',
      maxUsd: 5,
      cli,
      parentEnv: baseEnv,
      skipWarmup: true,
      checkSemantic: () => ({ ok: false, reason: 'missing' }),
      startDashboard: async () => ({
        port: 43210,
        pid: 0,
        url: 'http://127.0.0.1:43210',
        warmMethod: 'keyword',
        fallbackReason: null,
        stop: async () => {},
      }),
      log: () => {},
    });
    expect(memOffOnly.runs[0].status).toBe('done');

    const rep = await runAb({
      execute: true,
      tasksDir,
      armsFile,
      armIds: ['mem-on'],
      reps: 1,
      seed: 1,
      runtime: 'claude',
      model: 'claude-sonnet-5-6',
      maxUsd: 5,
      cli,
      parentEnv: baseEnv,
      skipWarmup: true,
      checkSemantic: () => ({ ok: true }),
      startDashboard: async () => ({
        port: 43210,
        pid: 0,
        url: 'http://127.0.0.1:43210',
        warmMethod: 'semantic',
        fallbackReason: null,
        stop: async () => {},
      }),
      log: () => {},
    });
    expect(rep.runs[0].status).toBe('done');
    expect(rep.runs[0].success).toBe(true);
    expect(rep.runs[0].dashboard.warmMethod).toBe('semantic');
  });
});

describe('Review 2 Finding 2: failed, quota-limited, and budget-squeezed turns', () => {
  it('marks quota-limited turns, excludes them from summary & paired results, counts spend, and retries on resume', async () => {
    const dir = mkTmp('mm-ab-f2-quota-');
    const logFile = join(dir, 'cli.jsonl');
    const modeFile = join(dir, 'mode.json');
    const outFile = join(dir, 'report.json');
    writeFileSync(modeFile, JSON.stringify({ kind: 'quota-on-core' }));
    const cli = makeFakeCli(dir, logFile, modeFile);
    const { tasksDir, armsFile } = makeSuite(dir, ['t1', 't2']);

    const first = await runAb({
      execute: true,
      tasksDir,
      armsFile,
      armIds: ['plain', 'core'],
      reps: 1,
      seed: 1,
      runtime: 'claude',
      model: 'claude-sonnet-5-6',
      maxUsd: 3.0,
      runCapOverride: 0.4,
      outFile,
      cli,
      parentEnv: baseEnv,
      skipWarmup: true,
      log: () => {},
    });

    const coreRuns = first.runs.filter((r: any) => r.arm === 'core');
    expect(coreRuns.every((r: any) => r.status === 'quota-limited')).toBe(true);
    expect(coreRuns.every((r: any) => r.success === undefined)).toBe(true);
    expect(first.summary.core.completed).toBe(0);
    expect(first.summary.core.failed).toBe(2);
    expect(first.summary.plain.completed).toBe(2);
    expect(first.paired.pairs['plain->core'].n).toBe(0);
    // 2 plain runs ($0.10 each) + 2 quota-limited core runs ($0.40 cap each) = $1.00.
    expect(first.spentUsd).toBeCloseTo(1.0);

    // Quota clears -> resume skips plain (done) and retries both core runs while keeping $1.00 prior spend.
    writeFileSync(modeFile, JSON.stringify({ costUsd: 0.1 }));
    const resumed = await runAb({
      execute: true,
      tasksDir,
      armsFile,
      armIds: ['plain', 'core'],
      reps: 1,
      seed: 1,
      runtime: 'claude',
      model: 'claude-sonnet-5-6',
      maxUsd: 3.0,
      runCapOverride: 0.4,
      outFile,
      cli,
      parentEnv: baseEnv,
      skipWarmup: true,
      log: () => {},
    });

    expect(resumed.runs.every((r: any) => r.status === 'done' && r.success === true)).toBe(true);
    expect(resumed.summary.core.completed).toBe(2);
    expect(resumed.summary.core.failed).toBe(0);
    expect(resumed.paired.pairs['plain->core'].n).toBe(2);
    expect(resumed.spentUsd).toBeCloseTo(1.2);
  });

  it('marks budget-squeezed turns, excludes them from results, counts spend, and retries on resume', async () => {
    const dir = mkTmp('mm-ab-f2-squeeze-');
    const logFile = join(dir, 'cli.jsonl');
    const modeFile = join(dir, 'mode.json');
    const outFile = join(dir, 'report.json');
    writeFileSync(
      modeFile,
      JSON.stringify({ kind: 'budget-when-squeezed', fullCap: 0.4, costUsd: 0.25 }),
    );
    const cli = makeFakeCli(dir, logFile, modeFile);
    const { tasksDir, armsFile } = makeSuite(dir, ['t1', 't2']);

    const first = await runAb({
      execute: true,
      tasksDir,
      armsFile,
      armIds: ['core'],
      reps: 1,
      seed: 1,
      runtime: 'claude',
      model: 'claude-sonnet-5-6',
      maxUsd: 0.45,
      runCapOverride: 0.4,
      outFile,
      cli,
      parentEnv: baseEnv,
      skipWarmup: true,
      log: () => {},
    });

    expect(first.runs[0].status).toBe('done');
    expect(first.runs[1].status).toBe('budget-squeezed');
    expect(first.runs[1].budgetSqueezed).toBe(true);
    expect(first.runs[1].success).toBeUndefined();
    expect(first.summary.core.completed).toBe(1);
    expect(first.summary.core.failed).toBe(1);
    expect(first.spentUsd).toBeCloseTo(0.45);
    expect(first.stoppedForBudget).toBe(true);

    const resumed = await runAb({
      execute: true,
      tasksDir,
      armsFile,
      armIds: ['core'],
      reps: 1,
      seed: 1,
      runtime: 'claude',
      model: 'claude-sonnet-5-6',
      maxUsd: 1.5,
      runCapOverride: 0.4,
      outFile,
      cli,
      parentEnv: baseEnv,
      skipWarmup: true,
      log: () => {},
    });

    expect(resumed.runs.every((r: any) => r.status === 'done' && r.success === true)).toBe(true);
    expect(resumed.summary.core.completed).toBe(2);
    expect(resumed.spentUsd).toBeCloseTo(0.7);
  });

  it('keeps normal max_turns exhaustion as a completed done FAIL result', async () => {
    const dir = mkTmp('mm-ab-f2-maxturns-');
    const modeFile = join(dir, 'mode.json');
    writeFileSync(modeFile, JSON.stringify({ kind: 'max-turns', costUsd: 0.2 }));
    const cli = makeFakeCli(dir, join(dir, 'cli.jsonl'), modeFile);
    const { tasksDir, armsFile } = makeSuite(dir, ['t1']);

    const rep = await runAb({
      execute: true,
      tasksDir,
      armsFile,
      armIds: ['core'],
      reps: 1,
      seed: 1,
      runtime: 'claude',
      model: 'claude-sonnet-5-6',
      maxUsd: 2.0,
      runCapOverride: 0.4,
      cli,
      parentEnv: baseEnv,
      skipWarmup: true,
      log: () => {},
    });

    expect(rep.runs[0].status).toBe('done');
    expect(rep.runs[0].stopReason).toBe('max_turns');
    expect(rep.runs[0].success).toBe(false);
    expect(rep.summary.core.completed).toBe(1);
    expect(rep.spentUsd).toBeCloseTo(0.2);
  });
});
