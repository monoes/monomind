/**
 * C external-linkage resolution must not cross into C++ files or methods
 * (which otherwise collide by name and turn valid C calls into AMBIGUOUS
 * name-only edges to `.hpp`/`.cpp` targets).
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildAsync } from '../../../pipeline/orchestrator.js';

const FILES: Record<string, string> = {
  'c/include/plants.h': 'int sprout(void);\nint moisten(int n);\n',
  'c/src/plants.c': '#include "../include/plants.h"\nint sprout(void) { return 1; }\n',
  'c/src/soil.c': '#include "../include/plants.h"\nint moisten(int n) { return n; }\n',
  'c/src/main.c':
    '#include "../include/plants.h"\nint main(void) { return sprout() + moisten(2); }\n',
  'cpp/include/plant.hpp': 'class Plant {\n public:\n  int sprout() { return 10; }\n};\n',
  'cpp/include/soil.hpp': 'namespace garden {\nint moisten(int n) { return n * 2; }\n}\n',
  'cpp/src/extra.cpp': 'int sprout() { return 20; }\n',
};

describe('resolveC cross-language isolation', () => {
  let root: string;
  let db: Database.Database;

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'resolve-c-'));
    for (const [path, content] of Object.entries(FILES)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), content);
    }
    await buildAsync(root, { codeOnly: true, onProgress: () => {} });
    db = new Database(join(root, '.monomind', 'monograph.db'), { readonly: true });
  }, 60_000);

  afterAll(() => {
    db?.close();
    rmSync(root, { recursive: true, force: true });
  });

  it('resolves external C calls only to C definitions, never to .hpp/.cpp methods or functions', () => {
    const edges = db
      .prepare(
        `SELECT t.file_path AS toFile, t.name AS toName, e.confidence AS confidence, e.reason AS reason
         FROM edges e
         JOIN nodes s ON s.id = e.source_id
         JOIN nodes t ON t.id = e.target_id
         WHERE e.relation = 'CALLS' AND s.file_path = 'c/src/main.c' AND s.name = 'main'
         ORDER BY toFile, toName`,
      )
      .all() as Array<{ toFile: string; toName: string; confidence: string; reason: string }>;

    expect(edges).toEqual([
      {
        toFile: 'c/src/plants.c',
        toName: 'sprout',
        confidence: 'EXTRACTED',
        reason: 'heuristic: import',
      },
      {
        toFile: 'c/src/soil.c',
        toName: 'moisten',
        confidence: 'EXTRACTED',
        reason: 'heuristic: import',
      },
    ]);
  });
});
