// Tests for the zero-cost #888 A/B localisation dry-run and hook latency
// benchmark (tests/eval/loc/bench-hint-context.mjs), plus report.mjs hintBlocks.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..', '..', '..');
const BENCH = join(HERE, 'bench-hint-context.mjs');
const REPORT = join(HERE, 'report.mjs');
const MONOGRAPH_PKG = join(ROOT, 'packages/@monomind/monograph');

const temps: string[] = [];
afterEach(() => {
  while (temps.length) rmSync(temps.pop() as string, { recursive: true, force: true });
});

async function makeTempGraphRepo(): Promise<string> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'hint-bench-')));
  temps.push(dir);
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync(
    'git',
    ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'c0'],
    { cwd: dir },
  );
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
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
});
