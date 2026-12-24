/**
 * The README's "Call edge support" matrix (#883), checked against a build of one
 * fixture repository: every cell is what the graph holds, every parsed extension
 * has a row, and a symbol of a language with a gap carries the notice that
 * `monograph_impact` and `monograph_context` print.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type Database from 'better-sqlite3';
import { getCallCoverageNotice } from '../../src/mcp-tools/call-coverage.js';
import { isSupportedExtension, SUPPORTED_EXTENSIONS } from '../../src/parsers/loader.js';
import { buildAsync } from '../../src/pipeline/orchestrator.js';
import { closeDb, openDb } from '../../src/storage/db.js';
import { resolvedEdgeSql } from '../../src/storage/edge-store.js';
import { FIXTURES, type Shape, symbolsOf } from './call-support-fixtures.js';

interface Row {
  language: string;
  extensions: string[];
  cells: Record<Shape, string>;
}

const SHAPES: Shape[] = ['bare', 'self', 'across'];

/** The rows of the table under the README's "Call edge support" heading. */
function readMatrix(): Row[] {
  const readme = readFileSync(new URL('../../README.md', import.meta.url), 'utf-8');
  const section = readme.split(/^### Call edge support$/m)[1]?.split(/^##/m)[0] ?? '';
  return section
    .split('\n')
    .filter((line) => line.startsWith('|'))
    .slice(2)
    .map((line) => {
      const [language, extensions, , bare, self, across] = line
        .split('|')
        .slice(1, -1)
        .map((cell) => cell.trim());
      return {
        language: language!,
        extensions: [...extensions!.matchAll(/`\.(\w+)`/g)].map((m) => m[1]!),
        cells: { bare: bare!, self: self!, across: across! },
      };
    });
}

const matrix = readMatrix();
const cases = matrix.flatMap((row) => row.extensions.map((ext) => ({ ext, row })));

describe('call edge support matrix', () => {
  let root: string;
  let db: Database.Database;

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'mg-call-support-'));
    const files = Object.values(FIXTURES).flatMap((f) => Object.entries(f.files));
    for (const [file, text] of [...files, ['docs/notes.md', '# Notes\n']]) {
      mkdirSync(dirname(join(root, file!)), { recursive: true });
      writeFileSync(join(root, file!), text!);
    }
    await buildAsync(root, { onProgress: () => {} });
    db = openDb(join(root, '.monomind', 'monograph.db'), { fileMustExist: true });
  }, 120_000);

  afterAll(() => {
    if (db) closeDb(db);
    if (root) rmSync(root, { recursive: true, force: true });
  });

  /** The ids of the declarations of `name`; a fixture symbol must be indexed. */
  function idsOf(name: string): string[] {
    const rows = db
      .prepare("SELECT id FROM nodes WHERE name = ? AND label IN ('Function', 'Method')")
      .all(name) as { id: string }[];
    return rows.map((r) => r.id);
  }

  /** The callers the graph would report for `to`: guesses (`AMBIGUOUS`) do not count. */
  function callersOf(to: string): string[] {
    const rows = db
      .prepare(
        `SELECT s.name FROM edges e JOIN nodes s ON s.id = e.source_id
         JOIN nodes t ON t.id = e.target_id
         WHERE e.relation = 'CALLS' AND t.name = ? AND ${resolvedEdgeSql('e')}`,
      )
      .all(to) as { name: string }[];
    return rows.map((r) => r.name);
  }

  it('has one row for every parsed extension', () => {
    const listed = cases.map((c) => `.${c.ext}`).sort();
    expect(listed).toEqual([...SUPPORTED_EXTENSIONS].sort());
    expect(SUPPORTED_EXTENSIONS.every(isSupportedExtension)).toBe(true);
    expect(Object.keys(FIXTURES).sort()).toEqual(cases.map((c) => c.ext).sort());
  });

  it.each(cases)('.$ext: the cells are what the graph holds', ({ ext, row }) => {
    const found = SHAPES.map((shape) => {
      if (!FIXTURES[ext]!.shapes.includes(shape)) return [shape, '—'];
      const { from, to } = symbolsOf(ext, shape);
      const callers = callersOf(to);
      if (!callers.includes(from)) {
        return [shape, callers.length === 0 ? 'no' : `called by ${callers.join(', ')}`];
      }
      const ways = FIXTURES[ext]!.also?.[shape] ?? [];
      const all = ways.every((w) => callersOf(w.to).includes(w.from));
      return [shape, all ? 'yes' : 'partly'];
    });
    expect(row.cells).toEqual(Object.fromEntries(found));
  });

  const ways = Object.entries(FIXTURES).flatMap(([ext, fixture]) =>
    Object.values(fixture.also ?? {})
      .flat()
      .map((w) => ({ ext, ...w })),
  );

  it.each(ways)('.$ext: $way', ({ from, to, resolved }) => {
    expect(idsOf(to), to).not.toEqual([]);
    expect(callersOf(to)).toEqual(resolved ? [from] : []);
  });

  it('records a Python `import *` as an import of the module', () => {
    const imported = db
      .prepare(
        `SELECT t.file_path AS p FROM edges e JOIN nodes s ON s.id = e.source_id
         JOIN nodes t ON t.id = e.target_id
         WHERE e.relation = 'IMPORTS' AND s.file_path = 'ext_py/taken/main.py'`,
      )
      .all();
    expect(imported).toEqual([{ p: 'ext_py/taken/helper_taken.py' }]);
  });

  it('names every way it resolves or misses in the README', () => {
    const readme = readFileSync(new URL('../../README.md', import.meta.url), 'utf-8');
    for (const { way } of ways) expect(readme).toContain(way);
  });

  // A "no" proves something only if both ends are symbols of the graph.
  it.each(cases)('.$ext: the callees are indexed', ({ ext }) => {
    for (const shape of FIXTURES[ext]!.shapes) {
      const { to } = symbolsOf(ext, shape);
      // Lua names a table method `Box:name`, which its extractor does not index.
      if (ext === 'lua' && shape === 'self') continue;
      expect(idsOf(to), to).not.toEqual([]);
    }
  });

  it.each(cases)('.$ext: the notice matches the row', ({ ext, row }) => {
    const cells = Object.values(row.cells).filter((cell) => cell !== '—');
    const { to } = symbolsOf(ext, 'bare');
    const notice = getCallCoverageNotice(db, { nodeId: idsOf(to)[0] });
    if (cells.every((cell) => cell === 'yes')) expect(notice).toBeNull();
    else if (cells.every((cell) => cell === 'no')) {
      expect(notice).toContain(`call edges are not extracted for ${row.language}`);
    } else expect(notice).toContain(`call edges are only partly extracted for ${row.language}`);
  });

  it('answers for a file, a name and a path', () => {
    const notice = /call edges are not extracted for Ruby/;
    expect(getCallCoverageNotice(db, { name: 'bareTo_rb' })).toMatch(notice);
    expect(getCallCoverageNotice(db, { name: 'same.rb', filePath: 'ext_rb/same.rb' })).toMatch(
      notice,
    );
  });

  it('says nothing about a document, an unknown name or an ambiguous one', () => {
    expect(getCallCoverageNotice(db, { name: 'notes.md' })).toBeNull();
    expect(getCallCoverageNotice(db, { name: 'no_such_symbol' })).toBeNull();
    // Several fixtures have a `lib.hpp`: the tools list the candidates.
    expect(getCallCoverageNotice(db, { name: 'lib.hpp' })).toBeNull();
    expect(getCallCoverageNotice(db, {})).toBeNull();
  });
});
