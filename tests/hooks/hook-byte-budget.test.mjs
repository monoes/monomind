/**
 * Byte-budget regression guard for `route` and `session-restore` on a
 * realistic fixture (with graph, registry, breached budget, high token spend,
 * shared instructions, and agent runtimes) so hook token bloat cannot creep back.
 */

import { execFileSync, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');
const HOOK_HANDLER = path.join(REPO_ROOT, '.claude', 'helpers', 'hook-handler.cjs');

/** Hard byte ceilings for stdout reaching the model on a realistic fixture. */
const ROUTE_MAX_BYTES = 160;
const SESSION_RESTORE_MAX_BYTES = 450;

let fixtureDir;

beforeAll(async () => {
  fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-hook-budget-'));
  execFileSync('git', ['init', '-q'], { cwd: fixtureDir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: fixtureDir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: fixtureDir });
  fs.writeFileSync(path.join(fixtureDir, 'index.ts'), 'export function handleMCPMessage() {}\n');
  execFileSync('git', ['add', 'index.ts'], { cwd: fixtureDir });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: fixtureDir });
  const head = execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd: fixtureDir,
    encoding: 'utf8',
  }).trim();

  // Point .claude/helpers at the repo helpers (simulating an up-to-date initialized project)
  fs.mkdirSync(path.join(fixtureDir, '.claude'), { recursive: true });
  fs.symlinkSync(
    path.join(REPO_ROOT, '.claude', 'helpers'),
    path.join(fixtureDir, '.claude', 'helpers'),
  );

  // Shared instructions already present inside CLAUDE.md
  const shared = '## Build\nRun pnpm test before committing.\n';
  fs.mkdirSync(path.join(fixtureDir, '.agents'), { recursive: true });
  fs.writeFileSync(path.join(fixtureDir, '.agents', 'shared_instructions.md'), shared);
  fs.writeFileSync(path.join(fixtureDir, 'CLAUDE.md'), `# Project\n\n${shared}`);

  // Realistic .monomind state: registry, breached budget, high spend, agent runtimes, fresh graph
  fs.mkdirSync(path.join(fixtureDir, '.monomind', 'metrics'), { recursive: true });
  fs.writeFileSync(
    path.join(fixtureDir, '.monomind', 'registry.json'),
    JSON.stringify({
      agents: [{ name: 'coder', description: 'Writes code', triggers: ['fix', 'bug'] }],
    }),
  );
  fs.writeFileSync(
    path.join(fixtureDir, '.monomind', 'budget.json'),
    JSON.stringify({ dailyLimit: 20, monthlyLimit: 500 }),
  );
  fs.writeFileSync(
    path.join(fixtureDir, '.monomind', 'metrics', 'token-summary.json'),
    JSON.stringify({
      todayCost: 135.73,
      todayCalls: 978,
      monthCost: 344.9,
      cachedAt: new Date().toISOString(),
    }),
  );
  fs.writeFileSync(
    path.join(fixtureDir, '.monomind', 'agent-runtimes.json'),
    JSON.stringify({
      v: 1,
      scannedAt: Date.now(),
      agents: [{ id: 'codex', installed: true, execution_supported: true }],
    }),
  );
  // Fresh markers so background self-heal / update checks stay quiet
  fs.writeFileSync(
    path.join(fixtureDir, '.monomind', 'last-update-check.json'),
    JSON.stringify({ timestamp: new Date().toISOString() }),
  );
  fs.writeFileSync(
    path.join(fixtureDir, '.monomind', 'helpers-heal-check.json'),
    JSON.stringify({ ts: Date.now() }),
  );
  fs.writeFileSync(
    path.join(fixtureDir, '.monomind', 'agent-runtimes-scan.json'),
    JSON.stringify({ ts: Date.now() }),
  );

  // Real monograph SQLite DB matching HEAD
  fs.mkdirSync(path.join(fixtureDir, 'node_modules', '@monoes'), { recursive: true });
  fs.symlinkSync(
    path.join(REPO_ROOT, 'packages', '@monomind', 'monograph'),
    path.join(fixtureDir, 'node_modules', '@monoes', 'monograph'),
  );
  const { openDb } = await import('../../packages/@monomind/monograph/dist/src/index.js');
  const db = openDb(path.join(fixtureDir, '.monomind', 'monograph.db'));
  db.exec(`
    INSERT INTO nodes (id, name, label, file_path) VALUES ('n1', 'handleMCPMessage', 'Function', 'index.ts');
    INSERT INTO nodes (id, name, label, file_path) VALUES ('n2', 'helper', 'Function', 'index.ts');
    INSERT INTO edges (id, source_id, target_id, relation) VALUES ('e1', 'n1', 'n2', 'CALLS');
    INSERT OR REPLACE INTO index_meta (key, value) VALUES ('last_commit_hash', '${head}');
  `);
  db.close();
});

afterAll(() => {
  if (fixtureDir) fs.rmSync(fixtureDir, { recursive: true, force: true });
});

function runHook(subcommand, payload) {
  const res = spawnSync(process.execPath, [HOOK_HANDLER, subcommand], {
    cwd: fixtureDir,
    env: {
      ...process.env,
      CLAUDE_PROJECT_DIR: fixtureDir,
      MONOMIND_HOOK_QUIET: '0',
      MONOMIND_DASHBOARD_AUTOSTART: '0',
      MONOMIND_MESH_AUTOJOIN: '0',
    },
    input: JSON.stringify(payload),
    encoding: 'utf-8',
    timeout: 10_000,
  });
  expect(res.status, res.stderr).toBe(0);
  return (res.stdout || '').trim();
}

describe('hook stdout byte budgets (realistic fixture)', () => {
  it(`keeps UserPromptSubmit:route under ${ROUTE_MAX_BYTES} bytes`, () => {
    const out = runHook('route', {
      session_id: 'budget-test',
      prompt: 'Fix the schema validation bug in handleMCPMessage',
    });
    const bytes = Buffer.byteLength(out, 'utf-8');
    expect(out).not.toContain('[SECOND BRAIN] skipped');
    expect(out).not.toContain('[BUDGET_BREACHED]');
    expect(out).not.toContain('[COST]');
    expect(out).not.toContain('[MONOGRAPH]');
    expect(bytes).toBeLessThanOrEqual(ROUTE_MAX_BYTES);
  });

  it(`keeps SessionStart:session-restore under ${SESSION_RESTORE_MAX_BYTES} bytes`, () => {
    const out = runHook('session-restore', {
      session_id: 'budget-test',
      source: 'startup',
    });
    const bytes = Buffer.byteLength(out, 'utf-8');
    expect(out).not.toContain('[INFO]');
    expect(out).not.toContain('[REGISTRY]');
    expect(out).not.toContain('[KNOWLEDGE_PRELOADED]');
    expect(out).not.toContain('[MONOGRAPH_ACTIVE]');
    expect(out).not.toContain('[MONOGRAPH_CONTEXT]');
    expect(out).not.toContain('[SHARED_INSTRUCTIONS]');
    expect(out).toContain('[AGENT_RUNTIMES]');
    expect(bytes).toBeLessThanOrEqual(SESSION_RESTORE_MAX_BYTES);
  });
});
