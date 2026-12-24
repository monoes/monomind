// Tests for the zero-cost query-script vs grep localisation benchmark harness
// under tests/eval/loc/ (Opportunity 7). Never invokes any paid LLM API.

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { closeDb, openDb } from '@monoes/monograph';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  buildDryRunPlan,
  buildQueryScriptForTask,
  compareOfflineTasks,
  extractTaskTerms,
  grepBaselineFiles,
} from './bench-query-script.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const HARNESS = join(HERE, 'bench-query-script.mjs');
const HARD_TASKS = JSON.parse(readFileSync(join(HERE, 'tasks-hard.json'), 'utf8')).tasks as Array<{
  id: string;
  goldFiles: string[];
  goldFunctions: Array<{ file: string; name: string }>;
  prompt: string;
  promptTitle: string;
}>;

describe('arms-query-script.json', () => {
  it('defines grep and opt-in query-script arms compatible with run.mjs', () => {
    const spec = JSON.parse(readFileSync(join(HERE, 'arms-query-script.json'), 'utf8'));
    expect(spec.arms.grep).toEqual({});
    expect(spec.arms['query-script']).toMatchObject({
      graph: true,
      mcpEnv: {
        MONOMIND_MCP_PROFILE: 'lean',
        MONOMIND_MCP_QUERY_SCRIPT: '1',
      },
    });
    expect(typeof spec.arms['query-script'].system).toBe('string');
  });
});

describe('bench-query-script dry-run planner (free, no paid calls)', () => {
  it('plans grep vs query-script across all tasks in tasks-hard.json', () => {
    const plan = buildDryRunPlan({
      arms: ['grep', 'query-script'],
      seeds: 1,
      variant: 'full',
      scale: 1.5,
    });
    expect(plan.paid).toBe(false);
    expect(plan.spentUsd).toBe(0);
    expect(plan.taskCount).toBe(HARD_TASKS.length);
    expect(plan.arms).toEqual(['grep', 'query-script']);
    expect(plan.trialCount).toBe(HARD_TASKS.length * 2);
    expect(plan.estimate.totalUsd).toBeGreaterThan(0);
    expect(plan.paidCommand).toContain('tests/eval/loc/run.mjs');
    expect(plan.paidCommand).toContain('--tasks-file tasks-hard.json');
    expect(plan.paidCommand).toContain('--arms-file arms-query-script.json');
    expect(plan.paidCommand).toContain('--arms grep,query-script');
  });

  it('runs the CLI in default dry-run mode with --json and spends $0', () => {
    const out = execFileSync(process.execPath, [HARNESS, '--json'], {
      encoding: 'utf8',
      timeout: 15_000,
    });
    const parsed = JSON.parse(out);
    expect(parsed.mode).toBe('dry-run');
    expect(parsed.paid).toBe(false);
    expect(parsed.spentUsd).toBe(0);
    expect(parsed.taskCount).toBe(HARD_TASKS.length);
    expect(parsed.arms).toEqual(['grep', 'query-script']);
  });

  it('extracts query terms and builds valid bounded scripts for every hard task', () => {
    for (const task of HARD_TASKS) {
      const terms = extractTaskTerms(task.prompt);
      expect(terms.length, task.id).toBeGreaterThan(0);
      const script = buildQueryScriptForTask(task);
      expect(script, task.id).toContain('monograph.search');
      expect(script, task.id).toContain('monograph.impact');
      expect(Buffer.byteLength(script, 'utf8'), task.id).toBeLessThan(4096);
    }
  });
});

describe('bench-query-script offline comparison (real isolated worker, $0)', () => {
  let root: string;
  let dbPath: string;

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'mm-loc-script-bench-'));
    mkdirSync(join(root, 'src', 'orgrt'), { recursive: true });
    mkdirSync(join(root, 'src', 'commands'), { recursive: true });
    mkdirSync(join(root, '.monomind'), { recursive: true });

    // Source files: only checkpoint.ts mentions the prompt term literally;
    // daemon.ts and resume.ts are connected via Monograph CALLS edges!
    writeFileSync(
      join(root, 'src/orgrt/checkpoint.ts'),
      'export function captureCheckpoint() { return { status: "running" }; }\n',
    );
    writeFileSync(
      join(root, 'src/orgrt/daemon.ts'),
      'import { captureCheckpoint } from "./checkpoint.js";\nexport function startOrg() { return captureCheckpoint(); }\n',
    );
    writeFileSync(
      join(root, 'src/commands/resume.ts'),
      'import { startOrg } from "../orgrt/daemon.js";\nexport function runAction() { return startOrg(); }\n',
    );

    dbPath = join(root, '.monomind', 'monograph.db');
    const db = openDb(dbPath);
    try {
      const insNode = db.prepare(
        `INSERT INTO nodes (id, label, name, norm_label, file_path, start_line, end_line, is_exported, language)
         VALUES (?, ?, ?, ?, ?, ?, ?, 1, 'typescript')`,
      );
      const insEdge = db.prepare(
        `INSERT INTO edges (id, source_id, target_id, relation, confidence, confidence_score, weight)
         VALUES (?, ?, ?, 'CALLS', 'EXTRACTED', 1.0, 1.0)`,
      );
      insNode.run(
        'fn:captureCheckpoint',
        'Function',
        'captureCheckpoint',
        'capturecheckpoint',
        'src/orgrt/checkpoint.ts',
        1,
        1,
      );
      insNode.run('fn:startOrg', 'Function', 'startOrg', 'startorg', 'src/orgrt/daemon.ts', 2, 2);
      insNode.run(
        'fn:runAction',
        'Function',
        'runAction',
        'runaction',
        'src/commands/resume.ts',
        2,
        2,
      );
      insEdge.run('e:1', 'fn:startOrg', 'fn:captureCheckpoint');
      insEdge.run('e:2', 'fn:runAction', 'fn:startOrg');
      db.prepare("INSERT OR REPLACE INTO index_meta (key, value) VALUES ('indexed_at', ?)").run(
        new Date().toISOString(),
      );
    } finally {
      closeDb(db);
    }
  });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('compares grep baseline against real monomind_query_script worker on multi-hop localisation', async () => {
    const syntheticTask = {
      id: 'synth-1',
      goldFiles: ['src/orgrt/checkpoint.ts', 'src/orgrt/daemon.ts', 'src/commands/resume.ts'],
      goldFunctions: [],
      prompt: 'captureCheckpoint status is stale and needs resuming across callers',
      promptTitle: 'captureCheckpoint stale status',
    };

    const grepFiles = grepBaselineFiles(root, extractTaskTerms(syntheticTask.prompt));
    expect(grepFiles).toContain('src/orgrt/checkpoint.ts');

    const { runQueryScript } = await import(
      '../../../packages/@monomind/cli/src/mcp-tools/query-script-tools.js'
    );
    const report = await compareOfflineTasks({
      tasks: [syntheticTask],
      repoRoot: root,
      dbPath,
      runScript: (code) => runQueryScript(code, { monographDbPath: dbPath, memoryDbPath: null }),
    });

    expect(report.paid).toBe(false);
    expect(report.spentUsd).toBe(0);
    expect(report.results).toHaveLength(1);
    const r = report.results[0]!;
    expect(r.queryScript.ok).toBe(true);
    expect(r.queryScript.bytes).toBeLessThanOrEqual(4096);
    expect(r.queryScript.files).toContain('src/orgrt/checkpoint.ts');
    expect(r.queryScript.files).toContain('src/orgrt/daemon.ts');
    expect(r.queryScript.files).toContain('src/commands/resume.ts');
    expect(r.queryScript.recall10).toBe(1);
    expect(r.queryScript.recall10).toBeGreaterThanOrEqual(r.grep.recall10);
  });
});
