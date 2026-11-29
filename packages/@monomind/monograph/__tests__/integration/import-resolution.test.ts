/**
 * #875: calls through re-exports, renames, default imports, dynamic imports,
 * require, workspace packages and tsconfig aliases reach their definition, and
 * impact says when a file imports a symbol in a way it could not trace.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getMonographImpact } from '../../src/mcp-tools/impact.js';
import { buildAsync } from '../../src/pipeline/orchestrator.js';
import { RESOLUTION_REPO } from './import-resolution-repo.js';

describe('import resolution (#875)', () => {
  let root: string;
  let db: Database.Database;

  const build = () => buildAsync(root, { codeOnly: true, onProgress: () => {} });

  /** `file:name` of every target of `relation` edges from `file[:name]`. */
  function targets(relation: string, file: string, name?: string): string[] {
    const rows = db
      .prepare(
        `SELECT DISTINCT t.file_path AS file, t.name AS name, t.label AS label FROM edges e
         JOIN nodes s ON s.id = e.source_id JOIN nodes t ON t.id = e.target_id
         WHERE e.relation = ? AND s.file_path = ? AND (? IS NULL OR s.name = ?)
           AND s.label != 'Process'`,
      )
      .all(relation, file, name ?? null, name ?? null) as {
      file: string;
      name: string;
      label: string;
    }[];
    return rows.map((r) => (r.label === 'File' ? r.file : `${r.file}:${r.name}`)).sort();
  }
  const calls = (file: string, name: string) => targets('CALLS', file, name);

  const impact = (file: string, name: string) => {
    const { id } = db
      .prepare("SELECT id FROM nodes WHERE file_path = ? AND name = ? AND label != 'Process'")
      .get(file, name) as { id: string };
    return getMonographImpact(db, { name, nodeId: id });
  };

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'mg-imports-'));
    for (const [file, text] of Object.entries(RESOLUTION_REPO)) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), text);
    }
    await build();
    db = new Database(join(root, '.monomind', 'monograph.db'), { readonly: true });
  }, 120_000);

  afterAll(() => {
    db?.close();
    rmSync(root, { recursive: true, force: true });
  });

  it('follows named and star re-exports, renames and the default export', () => {
    expect(calls('src/main.ts', 'main')).toEqual([
      'src/api-object.ts:send',
      'src/impl.ts:viaAlias',
      'src/impl.ts:viaBarrel',
      'src/impl.ts:viaDefault',
      'src/impl.ts:viaStar',
    ]);
  });

  it('follows chains, export lists, namespace re-exports and cycles', () => {
    expect(calls('src/chain-caller.ts', 'chain')).toEqual([
      'src/impl.ts:viaAlias',
      'src/impl.ts:viaBarrel',
      'src/impl.ts:viaDefault',
      'src/impl.ts:viaStar',
    ]);
  });

  it('binds `import()` results where they are visible', () => {
    expect(calls('src/dynamic.ts', 'destructured')).toEqual([
      'src/impl.ts:viaAlias',
      'src/impl.ts:viaBarrel',
    ]);
    expect(calls('src/dynamic.ts', 'namespace')).toEqual(['src/impl.ts:viaStar']);
    expect(calls('src/dynamic.ts', 'inline')).toEqual([
      'src/impl.ts:viaBarrel',
      'src/other.ts:pick',
    ]);
    expect(calls('src/dynamic.ts', 'thenned')).toEqual([
      'src/impl.ts:viaAlias',
      'src/impl.ts:viaStar',
    ]);
    expect(calls('src/dynamic.ts', 'together')).toEqual([
      'src/impl.ts:viaBarrel',
      'src/other.ts:pick',
    ]);
    expect(calls('src/dynamic.ts', 'assigned')).toEqual(['src/impl.ts:viaDefault']);
    expect(calls('src/dynamic.ts', 'caught')).toEqual(['src/impl.ts:viaStar']);
  });

  it('keeps a binding to its own function', () => {
    expect(calls('src/scoped.ts', 'fromImpl')).toEqual(['src/impl.ts:viaStar']);
    expect(calls('src/scoped.ts', 'fromOther')).toEqual(['src/other.ts:viaStar']);
    // Outside the binding, the name means nothing the graph knows.
    expect(calls('src/scoped.ts', 'unbound')).toEqual([]);
  });

  it('reads require() the same way', () => {
    expect(calls('src/legacy.cjs', 'legacy')).toEqual([
      'src/common.cjs:helper',
      'src/common.cjs:other',
    ]);
  });

  it('does not guess a target for a name an external module binds', () => {
    expect(calls('src/external.ts', 'useExternal')).toEqual(['src/other.ts:pick']);
  });

  it('resolves workspace packages by their `exports` and `main`', () => {
    expect(calls('apps/web/src/main.ts', 'boot')).toEqual([
      'apps/web/src/lib/debounce.ts:debounce',
      'modules/built/src/extra/tool.ts:tool',
      'modules/built/src/index.ts:built',
      'modules/lib/lib/main.ts:greet',
      'modules/lib/lib/more/wave.ts:wave',
    ]);
    expect(targets('IMPORTS', 'apps/web/src/main.ts')).toEqual([
      'apps/web/src/lib/debounce.ts',
      'modules/built/src/extra/tool.ts',
      'modules/built/src/index.ts',
      'modules/lib/lib/main.ts',
      'modules/lib/lib/more/wave.ts',
    ]);
  });

  it('records dynamic, require and mock imports as marked IMPORTS edges', () => {
    const reasons = db
      .prepare(
        `SELECT t.file_path AS file, e.reason AS reason FROM edges e
         JOIN nodes s ON s.id = e.source_id JOIN nodes t ON t.id = e.target_id
         WHERE e.relation = 'IMPORTS' AND s.file_path = 'tests/dynamic.test.ts'
         ORDER BY t.file_path`,
      )
      .all();
    expect(reasons).toEqual([
      { file: 'src/chain.ts', reason: null },
      { file: 'src/impl.ts', reason: 'dynamic import' },
      { file: 'src/other.ts', reason: 'vi.mock' },
    ]);
    // A type position names a module without loading it.
    expect(targets('IMPORTS', 'src/types-only.ts')).toEqual(['src/other.ts']);
  });

  it('links tests to what they import dynamically or mock', () => {
    expect(targets('TESTS', 'tests/dynamic.test.ts')).toEqual(
      expect.arrayContaining(['src/impl.ts', 'src/other.ts', 'src/impl.ts:viaStar']),
    );
    expect(impact('src/impl.ts', 'viaStar').affectedTests).toContain('tests/dynamic.test.ts');
  });

  it('points REFERENCES of a re-export at the definition', () => {
    expect(targets('REFERENCES', 'src/barrel2.ts')).toContain('src/impl.ts:viaBarrel');
  });

  it('says impact may be incomplete while an import is not traced to a call', () => {
    const passed = impact('src/untraced.ts', 'asCallback');
    expect(passed.possiblyIncomplete).toBe(true);
    expect(passed.untracedImporters).toEqual(['src/passes.ts']);
    // The module object handed on: any of its exports may be used.
    const whole = impact('src/escaped.ts', 'hidden');
    expect(whole.possiblyIncomplete).toBe(true);
    expect(whole.untracedImporters).toEqual(['src/passes.ts']);
  });

  it('does not say so when every import is traced', () => {
    const traced = impact('src/impl.ts', 'viaAlias');
    expect(traced.untracedImporters).toEqual([]);
    expect(traced.possiblyIncomplete).toBe(false);
  });

  it('keeps the same graph on an unchanged rebuild from the parse cache', async () => {
    const snapshot = () => {
      const reader = new Database(join(root, '.monomind', 'monograph.db'), { readonly: true });
      try {
        return {
          edges: reader.prepare('SELECT id, relation, reason FROM edges ORDER BY id').all(),
          nodes: reader.prepare('SELECT id, properties FROM nodes ORDER BY id').all(),
        };
      } finally {
        reader.close();
      }
    };
    const before = snapshot();
    await build();
    expect(snapshot()).toEqual(before);
  }, 120_000);
});
