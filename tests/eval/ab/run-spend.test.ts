// Tests for Review 2 Findings 3 & 4 on tests/eval/ab/run.mjs & SpendGuard:
//   3. Spend is reserved (cap persisted to outFile) before each turn starts and settled after,
//      so an interrupt mid-turn never loses spend
//   4. Partial usage on a failed turn is charged the cap (or observed overshoot if larger)
// Spends $0, never calls a real LLM, and never touches the real $HOME.
import { spawn } from 'node:child_process';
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
import { SpendGuard } from './lib.mjs';
// @ts-expect-error plain .mjs helper without type declarations
import { runAb } from './run.mjs';

const AB = dirname(fileURLToPath(import.meta.url));
const API_KEY_VAR = ['ANTHROPIC', 'API', 'KEY'].join('_');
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
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const argv = process.argv.slice(2);
const mode = existsSync(${JSON.stringify(modeFile)}) ? JSON.parse(readFileSync(${JSON.stringify(modeFile)}, 'utf8')) : {};
const log = (rec) => appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(rec) + '\\n');

if (argv[0] === '--version') { console.log('2.38.0'); process.exit(0); }
if (argv[0] === 'agent' && argv[1] === 'exec') {
  const opt = (k) => (argv.includes(k) ? argv[argv.indexOf(k) + 1] : null);
  const ws = opt('--cwd');
  const observed = mode.reportPath && existsSync(mode.reportPath)
    ? JSON.parse(readFileSync(mode.reportPath, 'utf8'))
    : null;
  log({
    cmd: 'agent-exec',
    observedSpent: observed?.spentUsd ?? null,
    observedStatuses: observed?.runs?.map((r) => r.status) ?? null,
  });

  if (mode.hangFile) {
    writeFileSync(mode.hangFile, String(process.pid));
    setInterval(() => {}, 10_000);
    await new Promise(() => {});
  }
  if (mode.kind === 'partial-crash') {
    console.log(JSON.stringify({ v: 1, type: 'usage', input_tokens: 50, output_tokens: 10, cost_usd: mode.partialUsd ?? 0.01 }));
    process.exit(137);
  }
  if (mode.kind === 'partial-timeout') {
    console.log(JSON.stringify({ v: 1, type: 'usage', input_tokens: 50, output_tokens: 10, cost_usd: mode.partialUsd ?? 0.01 }));
    console.log(JSON.stringify({ v: 1, type: 'error', code: 'timeout', fatal: false, message: 'exec exceeded overall timeout' }));
    console.log(JSON.stringify({ v: 1, type: 'done', exit_code: 124 }));
    process.exit(124);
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

function makeSuite(root: string) {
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
  writeFileSync(
    join(tasksDir, 't1.json'),
    JSON.stringify({
      id: 't1',
      fixture,
      prompt: 'Solve t1',
      memory: { core: '- Rule 42.\n' },
      check: { command: [process.execPath, 'check.mjs'], overlay, timeoutS: 30 },
      maxTurns: 5,
      timeoutS: 60,
    }),
  );
  const armsFile = join(root, 'arms.json');
  writeFileSync(
    armsFile,
    JSON.stringify({
      arms: {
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

describe('Review 2 Finding 3: reserve cap before turn starts, settle after', () => {
  it('SpendGuard.reserve() holds cap immediately and settles to exact cost or floor', () => {
    const g = new SpendGuard(2.0, 0.2);
    const r1 = g.reserve(0.5);
    expect(g.spentUsd).toBeCloseTo(0.7);
    expect(r1.settle(0.1)).toEqual({ chargedUsd: 0.1, costKnown: true });
    expect(g.spentUsd).toBeCloseTo(0.3);

    const r2 = g.reserve(0.5);
    expect(g.spentUsd).toBeCloseTo(0.8);
    expect(r2.settle(null, 0.01)).toEqual({ chargedUsd: 0.5, costKnown: false });
    expect(g.spentUsd).toBeCloseTo(0.8);

    const r3 = g.reserve(0.5);
    expect(r3.settle(null, 0.9)).toEqual({ chargedUsd: 0.9, costKnown: false });
    expect(g.spentUsd).toBeCloseTo(1.7);
  });

  it('persists reserved cap in outFile BEFORE spawning the agent turn and settles afterwards', async () => {
    const dir = mkTmp('mm-ab-f3-reserve-');
    const logFile = join(dir, 'cli.jsonl');
    const modeFile = join(dir, 'mode.json');
    const outFile = join(dir, 'report.json');
    writeFileSync(modeFile, JSON.stringify({ costUsd: 0.1, reportPath: outFile }));
    const cli = makeFakeCli(dir, logFile, modeFile);
    const { tasksDir, armsFile } = makeSuite(dir);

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
      runCapOverride: 0.5,
      outFile,
      cli,
      parentEnv: baseEnv,
      skipWarmup: true,
      log: () => {},
    });

    const calls = readFileSync(logFile, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    expect(calls[0].observedSpent).toBeCloseTo(0.5);
    expect(calls[0].observedStatuses).toEqual(['running']);
    expect(rep.spentUsd).toBeCloseTo(0.1);
    expect(rep.runs[0].status).toBe('done');
  });

  it('preserves reserved spend on SIGKILL mid-turn and retries the interrupted turn when resumed with more budget', async () => {
    const dir = mkTmp('mm-ab-f3-kill-');
    const logFile = join(dir, 'cli.jsonl');
    const modeFile = join(dir, 'mode.json');
    const outFile = join(dir, 'report.json');
    const hangFile = join(dir, 'hanging.pid');
    writeFileSync(modeFile, JSON.stringify({ hangFile }));
    const cli = makeFakeCli(dir, logFile, modeFile);
    const { tasksDir, armsFile } = makeSuite(dir);

    const driver = join(dir, 'driver.mjs');
    writeFileSync(
      driver,
      `import { runAb } from ${JSON.stringify(join(AB, 'run.mjs'))};
await runAb({
  execute: true,
  tasksDir: ${JSON.stringify(tasksDir)},
  armsFile: ${JSON.stringify(armsFile)},
  armIds: ['core'],
  reps: 1,
  seed: 1,
  runtime: 'claude',
  model: 'claude-sonnet-5-6',
  maxUsd: 0.5,
  runCapOverride: 0.5,
  outFile: ${JSON.stringify(outFile)},
  cli: ${JSON.stringify(cli)},
  parentEnv: ${JSON.stringify(baseEnv)},
  skipWarmup: true,
  log: () => {},
});
`,
    );

    const child = spawn(process.execPath, [driver], { stdio: 'ignore' });
    const deadline = Date.now() + 10_000;
    while (!existsSync(hangFile) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(existsSync(hangFile)).toBe(true);
    const hungPid = Number(readFileSync(hangFile, 'utf8').trim());
    child.kill('SIGKILL');
    await new Promise((r) => child.once('exit', r));
    try {
      process.kill(hungPid, 'SIGKILL');
    } catch {
      /* already gone */
    }

    const onDisk = JSON.parse(readFileSync(outFile, 'utf8'));
    expect(onDisk.spentUsd).toBeCloseTo(0.5);
    expect(onDisk.runs[0].status).toBe('running');

    // Resume with the same $0.50 cap must NOT run again.
    writeFileSync(modeFile, JSON.stringify({ costUsd: 0.1 }));
    const sameCap = await runAb({
      execute: true,
      tasksDir,
      armsFile,
      armIds: ['core'],
      reps: 1,
      seed: 1,
      runtime: 'claude',
      model: 'claude-sonnet-5-6',
      maxUsd: 0.5,
      runCapOverride: 0.5,
      outFile,
      cli,
      parentEnv: baseEnv,
      skipWarmup: true,
      log: () => {},
    });
    expect(sameCap.stoppedForBudget).toBe(true);
    expect(sameCap.spentUsd).toBeCloseTo(0.5);
    expect(sameCap.runs[0].status).toBe('skipped');

    // Resume with $1.50 retries the interrupted run and keeps its $0.50 in total spend ($0.60).
    const raised = await runAb({
      execute: true,
      tasksDir,
      armsFile,
      armIds: ['core'],
      reps: 1,
      seed: 1,
      runtime: 'claude',
      model: 'claude-sonnet-5-6',
      maxUsd: 1.5,
      runCapOverride: 0.5,
      outFile,
      cli,
      parentEnv: baseEnv,
      skipWarmup: true,
      log: () => {},
    });
    expect(raised.runs[0].status).toBe('done');
    expect(raised.runs[0].success).toBe(true);
    expect(raised.spentUsd).toBeCloseTo(0.6);
  }, 15_000);
});

describe('Review 2 Finding 4: partial usage on a failed turn is charged the cap', () => {
  it('charges the full cap (not $0.01) on partial usage + exit 137 or timeout, and preserves overshoot', async () => {
    for (const [kind, partialUsd, expectedCharged] of [
      ['partial-crash', 0.01, 1.0],
      ['partial-timeout', 0.01, 1.0],
      ['partial-crash', 1.3, 1.3],
    ] as const) {
      const dir = mkTmp(`mm-ab-f4-${kind}-`);
      const modeFile = join(dir, 'mode.json');
      writeFileSync(modeFile, JSON.stringify({ kind, partialUsd }));
      const cli = makeFakeCli(dir, join(dir, 'cli.jsonl'), modeFile);
      const { tasksDir, armsFile } = makeSuite(dir);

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
        runCapOverride: 1.0,
        cli,
        parentEnv: baseEnv,
        skipWarmup: true,
        log: () => {},
      });

      expect(rep.runs[0].status, kind).toBe('failed');
      expect(rep.runs[0].costKnown, kind).toBe(false);
      expect(rep.runs[0].costUsd, kind).toBeNull();
      expect(rep.runs[0].chargedUsd, kind).toBeCloseTo(expectedCharged);
      expect(rep.spentUsd, kind).toBeCloseTo(expectedCharged);
      expect(rep.summary.core.completed, kind).toBe(0);
    }
  });
});
