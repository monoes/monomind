// Tests for the zero-cost #888 A/B localisation dry-run and hook latency
// benchmark (tests/eval/loc/bench-hint-context.mjs), plus report.mjs hintBlocks.
import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..', '..', '..');
const BENCH = join(HERE, 'bench-hint-context.mjs');
const REPORT = join(HERE, 'report.mjs');
const RECALL = join(HERE, 'recall.mjs');
const RUN = join(HERE, 'run.mjs');
const MONOGRAPH_PKG = join(ROOT, 'packages/@monomind/monograph');

const temps: string[] = [];
afterEach(() => {
  while (temps.length) rmSync(temps.pop() as string, { recursive: true, force: true });
});

async function makeTempGraphRepo(withGit = true): Promise<string> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'hint-bench-')));
  temps.push(dir);
  let head = '0123456789abcdef0123456789abcdef01234567';
  if (withGit) {
    execFileSync('git', ['init', '-q'], { cwd: dir });
    execFileSync(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'c0'],
      { cwd: dir },
    );
    head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
  }
  const { openDb, closeDb } = await import(
    pathToFileURL(join(MONOGRAPH_PKG, 'dist/src/storage/db.js')).href
  );
  const db = openDb(join(dir, '.monomind', 'monograph.db'));
  db.prepare("INSERT INTO index_meta VALUES ('last_commit_hash', ?)").run(head);
  const insN = db.prepare(
    'INSERT INTO nodes (id, name, label, file_path, start_line, end_line, norm_label) VALUES (?, ?, ?, ?, ?, ?, ?)',
  );
  insN.run('f1', 'widget.ts', 'File', 'src/widget.ts', null, null, 'widget.ts');
  insN.run('cls', 'WidgetScorer', 'Class', 'src/widget.ts', 10, 80, 'widgetscorer');
  insN.run('fn', 'computeWidgetScore', 'Method', 'src/widget.ts', 42, 60, 'computewidgetscore');
  insN.run('c1', 'renderBoard', 'Function', 'src/board.ts', 5, 30, 'renderboard');
  insN.run('t1', 'widget.test.ts', 'File', 'src/__tests__/widget.test.ts', null, null, 'widget');
  const insE = db.prepare(
    'INSERT INTO edges (id, source_id, target_id, relation, confidence, confidence_score) VALUES (?, ?, ?, ?, ?, ?)',
  );
  insE.run('e1', 'c1', 'fn', 'CALLS', 'EXTRACTED', 0.85);
  insE.run('e2', 't1', 'f1', 'TESTS', 'INFERRED', 0.7);
  closeDb(db);
  mkdirSync(join(dir, 'node_modules', '@monoes'), { recursive: true });
  symlinkSync(MONOGRAPH_PKG, join(dir, 'node_modules', '@monoes', 'monograph'), 'junction');
  return dir;
}

describe('bench-hint-context.mjs (#888, #892)', () => {
  it('dry-run mode plans grep vs hint-line vs hint-block with $0 spend and runnable commands', () => {
    const r = spawnSync(
      process.execPath,
      [BENCH, '--mode', 'dry-run', '--tasks-file', 'tasks-hard.json', '--seeds', '2', '--json'],
      { encoding: 'utf8', timeout: 15000 },
    );
    expect(r.status, r.stderr).toBe(0);
    const data = JSON.parse(r.stdout);
    expect(data.mode).toBe('dry-run');
    expect(data.spentUsd).toBe(0);
    expect(data.arms).toEqual(['grep', 'hint-line', 'hint-block']);
    expect(data.tasks).toBe(19);
    expect(data.seeds).toBe(2);
    expect(data.estimate.trials).toBe(19 * 3 * 2);
    expect(data.estimate.totalUsd).toBeGreaterThan(0);
    expect(data.commands.run).toContain('run.mjs');
    expect(data.commands.run).toContain('--arms grep,hint-line,hint-block');
    expect(data.commands.report).toContain('report.mjs');
    expect(data.commands.recall).toContain('recall.mjs');
  });

  it('latency mode measures pre-search hook off vs on and in-process block timing under a temp HOME', async () => {
    const repo = await makeTempGraphRepo();
    const r = spawnSync(
      process.execPath,
      [
        BENCH,
        '--mode',
        'latency',
        '--project',
        repo,
        '--symbols',
        'computeWidgetScore',
        '--rounds',
        '2',
        '--json',
      ],
      { encoding: 'utf8', timeout: 20000 },
    );
    expect(r.status, r.stderr).toBe(0);
    const data = JSON.parse(r.stdout);
    expect(data.mode).toBe('latency');
    expect(data.spentUsd).toBe(0);
    expect(data.rounds).toBe(2);
    expect(data.hookOff.samples).toBe(2);
    expect(data.hookOn.samples).toBe(2);
    expect(data.hookOff.blocksEmitted).toBe(0);
    expect(data.hookOn.blocksEmitted).toBe(2);
    expect(data.hookOff.p50Ms).toBeGreaterThanOrEqual(0);
    expect(data.hookOn.p95Ms).toBeGreaterThanOrEqual(data.hookOn.p50Ms);
    expect(data.inProcess.samples).toBe(2);
    expect(data.inProcess.p50Ms).toBeGreaterThanOrEqual(0);
  });

  it('report.mjs markdown summary includes hint blocks alongside hint lines', () => {
    const ledger = join(HERE, 'results', '2026-12-full.jsonl');
    const r = spawnSync(process.execPath, [REPORT, ledger, '--base', 'hint-line'], {
      encoding: 'utf8',
      timeout: 15000,
    });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('| hint lines | hint blocks |');
  });

  it('uses distinct ledger paths per task set and model', () => {
    const runDry = (args: string[]) => {
      const r = spawnSync(process.execPath, [BENCH, '--mode', 'dry-run', '--json', ...args], {
        encoding: 'utf8',
        timeout: 15000,
      });
      expect(r.status, r.stderr).toBe(0);
      return JSON.parse(r.stdout);
    };
    const a = runDry(['--tasks-file', 'tasks.json', '--model', 'claude-sonnet-5-5']);
    const b = runDry(['--tasks-file', 'tasks-hard.json', '--model', 'claude-sonnet-5-5']);
    const c = runDry([
      '--tasks-file',
      'tasks.json',
      '--model',
      'my-model',
      '--price',
      '2,4,0.1,10',
    ]);
    const outOf = (cmd: string) => cmd.match(/--out\s+(\S+)/)?.[1];
    expect(outOf(a.commands.run)).not.toBe(outOf(b.commands.run));
    expect(outOf(a.commands.run)).not.toBe(outOf(c.commands.run));
    expect(outOf(b.commands.run)).not.toBe(outOf(c.commands.run));
    expect(a.commands.report).toContain(outOf(a.commands.run) as string);
    expect(b.commands.recall).toContain(outOf(b.commands.run) as string);
  });

  it('forwards --price, --arms-file, and --scale to the printed run.mjs command', () => {
    const r = spawnSync(
      process.execPath,
      [
        BENCH,
        '--mode',
        'dry-run',
        '--model',
        'my-model',
        '--price',
        '2,4,0.1,10',
        '--arms-file',
        'arms.json',
        '--scale',
        '1.5',
        '--json',
      ],
      { encoding: 'utf8', timeout: 15000 },
    );
    expect(r.status, r.stderr).toBe(0);
    const data = JSON.parse(r.stdout);
    expect(data.commands.run).toContain('--price 2,4,0.1,10');
    expect(data.commands.run).toContain('--arms-file arms.json');
    expect(data.commands.run).toContain('--scale 1.5');
    // Verify the printed run.mjs command works in dry-run mode (without --execute)
    const runArgs = data.commands.run
      .replace(/^node\s+tests\/eval\/loc\/run\.mjs\s+/, '')
      .replace(/\s+--execute$/, '')
      .split(/\s+/);
    const dryRun = spawnSync(process.execPath, [RUN, ...runArgs], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 15000,
    });
    expect(dryRun.status, dryRun.stderr).toBe(0);
  });

  it('handles path-form --tasks-file for prepare and recall commands', () => {
    const r = spawnSync(
      process.execPath,
      [BENCH, '--mode', 'dry-run', '--tasks-file', 'tests/eval/loc/tasks-hard.json', '--json'],
      { cwd: ROOT, encoding: 'utf8', timeout: 15000 },
    );
    expect(r.status, r.stderr).toBe(0);
    const data = JSON.parse(r.stdout);
    expect(data.commands.prepare).toContain('task-spec-hard.json');
    expect(data.commands.prepare).toContain('tasks-hard.json');
    expect(data.commands.recall).toContain('--tasks-file tasks-hard.json');
    // recall.mjs itself should also accept a path-form --tasks-file without ENOENT
    const ledger = join(HERE, 'results', '2026-12-full.jsonl');
    const rec = spawnSync(
      process.execPath,
      [RECALL, ledger, '--tasks-file', 'tests/eval/loc/tasks-hard.json', '--base', 'hint-line'],
      { cwd: ROOT, encoding: 'utf8', timeout: 15000 },
    );
    expect(rec.status, rec.stderr).toBe(0);
  });

  it('latency mode does not pollute the target project telemetry files', async () => {
    const repo = await makeTempGraphRepo();
    const metricsDir = join(repo, '.monomind', 'metrics');
    mkdirSync(metricsDir, { recursive: true });
    const usageFile = join(metricsDir, 'graph-usage.json');
    const latFile = join(metricsDir, 'hook-latency.json');
    writeFileSync(usageFile, JSON.stringify({ sentinel: 1 }));
    writeFileSync(latFile, JSON.stringify({ sentinel: 2 }));

    const r = spawnSync(
      process.execPath,
      [
        BENCH,
        '--mode',
        'latency',
        '--project',
        repo,
        '--symbols',
        'computeWidgetScore',
        '--rounds',
        '2',
        '--json',
      ],
      { encoding: 'utf8', timeout: 20000 },
    );
    expect(r.status, r.stderr).toBe(0);
    expect(JSON.parse(readFileSync(usageFile, 'utf8'))).toEqual({ sentinel: 1 });
    expect(JSON.parse(readFileSync(latFile, 'utf8'))).toEqual({ sentinel: 2 });
    expect(existsSync(join(repo, '.monomind', 'graph-gate-state.json'))).toBe(false);
  });

  it('latency mode fails when on-run emits zero [MONOGRAPH_CONTEXT] blocks', async () => {
    const nonGitRepo = await makeTempGraphRepo(false);
    const r = spawnSync(
      process.execPath,
      [
        BENCH,
        '--mode',
        'latency',
        '--project',
        nonGitRepo,
        '--symbols',
        'computeWidgetScore',
        '--rounds',
        '1',
        '--json',
      ],
      { encoding: 'utf8', timeout: 20000 },
    );
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/0 \[MONOGRAPH_CONTEXT\] blocks/i);
  });
});
