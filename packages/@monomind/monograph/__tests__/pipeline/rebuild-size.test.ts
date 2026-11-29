/**
 * #881: rebuilding an unchanged tree must not keep growing the database, and
 * the name index, filled once at the end of a build, must come out complete with
 * its triggers back in place.
 */
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildAsync } from '../../src/pipeline/orchestrator.js';
import { closeDb, openDb } from '../../src/storage/db.js';

let repo: string;

const dbPath = () => join(repo, '.monomind', 'monograph.db');
const build = () => buildAsync(repo, { onProgress: () => {} });

function read<T>(fn: (db: ReturnType<typeof openDb>) => T): T {
  const db = openDb(dbPath());
  try {
    return fn(db);
  } finally {
    closeDb(db);
  }
}

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), 'mg-rebuild-size-'));
  for (let f = 0; f < 30; f++) {
    const functions = Array.from(
      { length: 20 },
      (_, i) => `export function handler${f}x${i}() { return handler${f}x${(i + 1) % 20}(); }`,
    );
    writeFileSync(join(repo, `module${f}.ts`), `${functions.join('\n')}\n`);
    writeFileSync(join(repo, `notes${f}.md`), `# Notes ${f}\n\nSee \`handler${f}x0\`. #notes\n`);
  }
});

afterEach(() => {
  rmSync(repo, { recursive: true, force: true });
});

describe('rebuilding an unchanged tree', () => {
  it('grows the database by less than 5% over ten builds', async () => {
    await build();
    const first = statSync(dbPath()).size;

    for (let i = 0; i < 10; i++) await build();

    expect(statSync(dbPath()).size).toBeLessThan(first * 1.05);
  }, 120000);

  it('leaves a complete name index and its triggers', async () => {
    await build();
    await build();

    read((db) => {
      db.exec("INSERT INTO nodes_fts(nodes_fts, rank) VALUES ('integrity-check', 1)");
      expect(
        db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' ORDER BY name")
          .all(),
      ).toEqual([
        { name: 'nodes_fts_delete' },
        { name: 'nodes_fts_insert' },
        { name: 'nodes_fts_update' },
      ]);
      expect(
        db.prepare("SELECT COUNT(*) AS n FROM nodes_fts WHERE nodes_fts MATCH 'handler7x3'").get(),
      ).toEqual({ n: 1 });
    });
  });

  it('keeps the name index and triggers of the previous graph when a build fails', async () => {
    await build();

    await expect(
      buildAsync(repo, {
        onProgress: (p) => {
          if (p.phase === 'summaries') throw new Error('interrupted');
        },
      }),
    ).rejects.toThrow('interrupted');

    read((db) => {
      db.exec("INSERT INTO nodes_fts(nodes_fts, rank) VALUES ('integrity-check', 1)");
      expect(
        db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'trigger'").get(),
      ).toEqual({ n: 3 });
    });
  });
});
