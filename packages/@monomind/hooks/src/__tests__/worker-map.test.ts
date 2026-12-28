import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createMapWorker } from '../workers/worker-map.js';

const tempDirs: string[] = [];

function makeTempRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'hooks-worker-map-'));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@local', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('createMapWorker', () => {
  it('computes top 3 high-degree symbols with stable tie-breaking and reports staleness from index_meta', async () => {
    const repo = makeTempRepo();
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, 'commit', '-q', '--allow-empty', '-m', 'c0');
    const indexedCommit = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'commit', '-q', '--allow-empty', '-m', 'c1');
    git(repo, 'commit', '-q', '--allow-empty', '-m', 'c2');

    const dbDir = join(repo, '.monomind');
    mkdirSync(dbDir, { recursive: true });
    const dbPath = join(dbDir, 'monograph.db');

    const monographSpec = '@monoes/monograph';
    const { openDb, closeDb } = await import(monographSpec);
    const db = openDb(dbPath);
    try {
      const insNode = db.prepare(
        'INSERT INTO nodes (id, label, name, norm_label, file_path, start_line) VALUES (?, ?, ?, ?, ?, ?)',
      );
      const insEdge = db.prepare(
        'INSERT INTO edges (id, source_id, target_id, relation, confidence, confidence_score) VALUES (?, ?, ?, ?, ?, ?)',
      );

      // Excluded File node with huge degree — must not appear in topFiles.
      insNode.run('file_hub', 'File', 'hub.ts', 'hub.ts', 'src/hub.ts', null);
      // Four candidate symbols: alpha (degree 5), beta (degree 3), gamma (degree 3), delta (degree 1).
      // Tie between beta and gamma is broken stably by id ascending (fn_beta < fn_gamma).
      // Insert fn_gamma before fn_beta so rowid order disagrees with id ASC tie-breaking.
      insNode.run('fn_alpha', 'Function', 'alpha', 'alpha', 'src/alpha.ts', 10);
      insNode.run('fn_gamma', 'Function', 'gamma', 'gamma', 'src/gamma.ts', 30);
      insNode.run('fn_beta', 'Function', 'beta', 'beta', 'src/beta.ts', 20);
      insNode.run('fn_delta', 'Function', 'delta', 'delta', 'src/delta.ts', 40);

      // Edges touching file_hub (6 edges)
      for (let i = 0; i < 6; i++) {
        insNode.run(`leaf_${i}`, 'Variable', `leaf${i}`, `leaf${i}`, 'src/leaves.ts', i + 1);
        insEdge.run(`e_hub_${i}`, 'file_hub', `leaf_${i}`, 'CONTAINS', 'EXTRACTED', 1);
      }
      // fn_alpha: 3 outgoing + 2 incoming = degree 5
      insEdge.run('e_a1', 'fn_alpha', 'leaf_0', 'CALLS', 'EXTRACTED', 1);
      insEdge.run('e_a2', 'fn_alpha', 'leaf_1', 'CALLS', 'EXTRACTED', 1);
      insEdge.run('e_a3', 'fn_alpha', 'leaf_2', 'CALLS', 'EXTRACTED', 1);
      insEdge.run('e_a4', 'fn_beta', 'fn_alpha', 'CALLS', 'EXTRACTED', 1);
      insEdge.run('e_a5', 'fn_gamma', 'fn_alpha', 'CALLS', 'EXTRACTED', 1);
      // fn_beta: 1 outgoing (e_a4) + 2 incoming = degree 3
      insEdge.run('e_b1', 'leaf_3', 'fn_beta', 'CALLS', 'EXTRACTED', 1);
      insEdge.run('e_b2', 'leaf_4', 'fn_beta', 'CALLS', 'EXTRACTED', 1);
      // fn_gamma: 1 outgoing (e_a5) + 2 incoming = degree 3
      insEdge.run('e_g1', 'leaf_4', 'fn_gamma', 'CALLS', 'EXTRACTED', 1);
      insEdge.run('e_g2', 'leaf_5', 'fn_gamma', 'CALLS', 'EXTRACTED', 1);
      // fn_delta: 1 outgoing = degree 1
      insEdge.run('e_d1', 'fn_delta', 'leaf_5', 'CALLS', 'EXTRACTED', 1);

      db.prepare(
        "INSERT OR REPLACE INTO index_meta (key, value) VALUES ('last_commit_hash', ?)",
      ).run(indexedCommit);
    } finally {
      closeDb(db);
    }

    const result = await createMapWorker(repo)();
    expect(result.success).toBe(true);

    const metricsFile = join(repo, '.monomind', 'metrics', 'codebase-map.json');
    expect(existsSync(metricsFile)).toBe(true);
    const written = JSON.parse(readFileSync(metricsFile, 'utf8'));

    expect(written.graph).toEqual({ nodes: 11, edges: 16 });
    expect(written.topFiles).toEqual([
      { ref: 'src/alpha.ts:10', degree: 5 },
      { ref: 'src/beta.ts:20', degree: 3 },
      { ref: 'src/gamma.ts:30', degree: 3 },
    ]);
    expect(written.graphStaleness).toEqual({ commitsBehind: 2 });
  });

  it('skips staleness when last_commit_hash in index_meta is malformed', async () => {
    const repo = makeTempRepo();
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, 'commit', '-q', '--allow-empty', '-m', 'c0');

    const dbDir = join(repo, '.monomind');
    mkdirSync(dbDir, { recursive: true });
    const dbPath = join(dbDir, 'monograph.db');

    const monographSpec = '@monoes/monograph';
    const { openDb, closeDb } = await import(monographSpec);
    const db = openDb(dbPath);
    try {
      db.prepare(
        "INSERT OR REPLACE INTO index_meta (key, value) VALUES ('last_commit_hash', ?)",
      ).run('not-a-hash;rm -rf /');
    } finally {
      closeDb(db);
    }

    const result = await createMapWorker(repo)();
    expect(result.success).toBe(true);
    const data = result.data as Record<string, unknown>;
    expect(data.graphStaleness).toBeUndefined();
  });
});
