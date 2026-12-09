/**
 * Refs #888: behind MONOMIND_HINT_CONTEXT=1, a [MONOGRAPH_HINT] grows a small
 * [MONOGRAPH_CONTEXT] block (enclosing symbol, top callers, tests, importers)
 * built only from edges at or above a confidence threshold. Off by default,
 * capped in size, and failing open: any graph error leaves the one-line hint.
 */

import { execFileSync, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const HELPERS = path.resolve(__dirname, '../../.claude/helpers');
const HANDLER = path.join(HELPERS, 'hook-handler.cjs');
const { _hintContextBlock } = require(path.join(HELPERS, 'utils', 'monograph.cjs'));

let tmp;

function git(...args) {
  return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
    cwd: tmp,
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
}

const F = 'src/score/widget.ts';
const NODES = [
  // id, name, label, file, start, end
  ['file_w', 'widget.ts', 'File', F, null, null],
  ['cls', 'WidgetScorer', 'Class', F, 10, 80],
  ['fn', 'computeWidgetScore', 'Method', F, 42, 60],
  ['c1', 'renderBoard', 'Function', 'src/ui/board.ts', 5, 30],
  ['c2', 'rankWidgets', 'Function', 'src/rank.ts', 12, 40],
  ['c3', 'guessCaller', 'Function', 'src/guess.ts', 1, 9],
  ['c4', 'lowCaller', 'Function', 'src/low.ts', 1, 9],
  ['c5', 'thirdCaller', 'Function', 'src/third.ts', 3, 9],
  ['c6', 'fourthCaller', 'Function', 'src/fourth.ts', 3, 9],
  ['t1', 'widget.test.ts', 'File', 'src/__tests__/widget.test.ts', null, null],
  ['i1', 'board.ts', 'File', 'src/ui/board.ts', null, null],
  ['i2', 'rank.ts', 'File', 'src/rank.ts', null, null],
];
const EDGES = [
  // source, target, relation, confidence, score
  ['c1', 'fn', 'CALLS', 'EXTRACTED', 0.75],
  ['c2', 'fn', 'CALLS', 'INFERRED', 0.7],
  ['c3', 'fn', 'CALLS', 'AMBIGUOUS', 0.9], // ambiguous is dropped even with a high score
  ['c4', 'fn', 'CALLS', 'INFERRED', 0.3], // below the threshold
  ['c5', 'fn', 'CALLS', 'INFERRED', 0.6],
  ['c6', 'fn', 'CALLS', 'INFERRED', 0.6],
  ['t1', 'file_w', 'TESTS', 'INFERRED', 0.7],
  ['i1', 'file_w', 'IMPORTS', 'EXTRACTED', 0.9],
  ['i2', 'file_w', 'IMPORTS', 'EXTRACTED', 0.9],
];

function makeDb(dbPath, { edges = true } = {}) {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE index_meta (key TEXT PRIMARY KEY, value TEXT)');
  db.exec(
    'CREATE TABLE nodes (id TEXT, name TEXT, label TEXT, file_path TEXT, start_line INTEGER, end_line INTEGER)',
  );
  const insN = db.prepare('INSERT INTO nodes VALUES (?, ?, ?, ?, ?, ?)');
  for (const n of NODES) insN.run(...n);
  if (edges) {
    db.exec(
      'CREATE TABLE edges (id TEXT, source_id TEXT, target_id TEXT, relation TEXT, confidence TEXT, confidence_score REAL)',
    );
    const insE = db.prepare('INSERT INTO edges VALUES (?, ?, ?, ?, ?, ?)');
    EDGES.forEach((e, i) => insE.run(`e${i}`, ...e));
  }
  return db;
}

// A fresh graph (index_meta = HEAD), plus a stub @monoes/monograph whose
// openDb() is node:sqlite: enough for the hooks.
function freshGraphProject(opts) {
  git('init', '-q');
  git('commit', '-q', '--allow-empty', '-m', 'c0');
  fs.mkdirSync(path.join(tmp, '.monomind'), { recursive: true });
  const db = makeDb(path.join(tmp, '.monomind', 'monograph.db'), opts);
  db.prepare("INSERT INTO index_meta VALUES ('last_commit_hash', ?)").run(git('rev-parse', 'HEAD'));
  db.close();
  const pkg = path.join(tmp, 'node_modules', '@monoes', 'monograph');
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(
    path.join(pkg, 'package.json'),
    JSON.stringify({ name: '@monoes/monograph', version: '0.0.0', main: 'index.cjs' }),
  );
  fs.writeFileSync(
    path.join(pkg, 'index.cjs'),
    "const { DatabaseSync } = require('node:sqlite');\n" +
      'exports.openDb = (p) => new DatabaseSync(p, { readOnly: true });\n',
  );
}

function runHook(command, input, extraEnv = {}) {
  const env = { ...process.env, CLAUDE_PROJECT_DIR: tmp, ...extraEnv };
  delete env.MONOMIND_HOOK_QUIET;
  delete env.MONOMIND_SDK_AGENT;
  env.MONOMIND_GRAPH_GATE = 'off';
  if (!('MONOMIND_HINT_CONTEXT' in extraEnv)) delete env.MONOMIND_HINT_CONTEXT;
  return spawnSync(process.execPath, [HANDLER, command], {
    cwd: tmp,
    env,
    input: JSON.stringify(input),
    encoding: 'utf-8',
    timeout: 15000,
  });
}

function contextOf(r) {
  expect(r.status).toBe(0);
  return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput.additionalContext : '';
}

const SEARCH = { tool_name: 'Grep', tool_input: { pattern: 'computeWidgetScore' } };
const ON = { MONOMIND_HINT_CONTEXT: '1' };

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hint-ctx-')));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('_hintContextBlock (Refs #888)', () => {
  let db;
  beforeEach(() => {
    db = makeDb(path.join(tmp, 'g.db'));
  });
  afterEach(() => db.close());
  const row = { name: 'computeWidgetScore', file_path: F, start_line: 42 };

  it('lists the enclosing symbol, confident callers, tests and importers', () => {
    const block = _hintContextBlock(db, row);
    expect(block).toMatch(
      /^\[MONOGRAPH_CONTEXT\] computeWidgetScore \(Method\) src\/score\/widget\.ts:42-60 in WidgetScorer/,
    );
    expect(block).toContain('callers: renderBoard (src/ui/board.ts:5)');
    expect(block).toContain('rankWidgets (src/rank.ts:12)');
    expect(block).toContain('tests: src/__tests__/widget.test.ts');
    expect(block).toContain('importers: src/rank.ts, src/ui/board.ts');
  });

  it('drops ambiguous and low-confidence edges', () => {
    const block = _hintContextBlock(db, row);
    expect(block).not.toContain('guessCaller');
    expect(block).not.toContain('lowCaller');
  });

  it('keeps at most three callers and stays under the character cap', () => {
    const block = _hintContextBlock(db, row);
    const callers = block.split('\n').find((l) => l.includes('callers:'));
    expect(callers.split('),').length).toBe(3);
    expect(callers).toContain('(+1 more)');
    expect(_hintContextBlock(db, row, { maxChars: 120 }).length).toBeLessThanOrEqual(120);
  });

  it('raises the threshold when asked', () => {
    const block = _hintContextBlock(db, row, { threshold: 0.72 });
    expect(block).toContain('renderBoard');
    expect(block).not.toContain('rankWidgets');
  });

  it('returns null for an unknown node and on a graph without edges', () => {
    expect(_hintContextBlock(db, { name: 'nope', file_path: F, start_line: 1 })).toBeNull();
    const bare = makeDb(path.join(tmp, 'bare.db'), { edges: false });
    try {
      expect(_hintContextBlock(bare, row)).toBeNull();
    } finally {
      bare.close();
    }
  });
});

describe('hook output with MONOMIND_HINT_CONTEXT (Refs #888)', () => {
  it('is off by default: the one-line hint only', () => {
    freshGraphProject();
    const ctx = contextOf(runHook('pre-search', SEARCH));
    expect(ctx).toContain('[MONOGRAPH_HINT] computeWidgetScore found at src/score/widget.ts:42');
    expect(ctx).not.toContain('[MONOGRAPH_CONTEXT]');
  });

  it('pre-search adds the block after the hint when switched on', () => {
    freshGraphProject();
    const ctx = contextOf(runHook('pre-search', SEARCH, ON));
    expect(ctx).toContain('[MONOGRAPH_HINT] computeWidgetScore found at src/score/widget.ts:42');
    expect(ctx).toContain('[MONOGRAPH_CONTEXT] computeWidgetScore (Method)');
    expect(ctx).toContain('callers: renderBoard');
  });

  it('pre-bash grep adds the block too', () => {
    freshGraphProject();
    const ctx = contextOf(
      runHook(
        'pre-bash',
        { tool_name: 'Bash', tool_input: { command: 'grep -rn "computeWidgetScore" src' } },
        ON,
      ),
    );
    expect(ctx).toContain('[MONOGRAPH_CONTEXT] computeWidgetScore (Method)');
  });

  it('fails open: without an edges table the hint still arrives, without a block', () => {
    freshGraphProject({ edges: false });
    const ctx = contextOf(runHook('pre-search', SEARCH, ON));
    expect(ctx).toContain('[MONOGRAPH_HINT] computeWidgetScore found at');
    expect(ctx).not.toContain('[MONOGRAPH_CONTEXT]');
  });
});
