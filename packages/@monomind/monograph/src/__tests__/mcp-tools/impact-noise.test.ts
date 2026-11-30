// What impact and context count as a caller: not documents, not what only
// reaches the symbol through type references; subclasses and implementers are
// told apart, and an extending file is not an untraced importer.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type Database from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getMonographContext } from '../../mcp-tools/context.js';
import { directDependentsOf, getMonographImpact } from '../../mcp-tools/impact.js';
import { buildAsync } from '../../pipeline/orchestrator.js';
import { closeDb, openDb } from '../../storage/db.js';

const FILES: Record<string, string> = {
  'src/shape.ts':
    'export interface Shape {\n  sides: number;\n}\n' +
    'export class Polygon {\n  count(): number {\n    return 3;\n  }\n}\n',
  'src/square.ts':
    "import type { Shape } from './shape';\n" +
    'export class Square implements Shape {\n  sides = 4;\n}\n',
  'src/triangle.ts':
    "import { Polygon } from './shape';\nexport class Triangle extends Polygon {}\n",
  'src/describe.ts':
    "import type { Shape } from './shape';\n" +
    'export function describeShape(shape: Shape): string {\n  return String(shape.sides);\n}\n',
  'src/report.ts':
    "import { describeShape } from './describe';\n" +
    'export function report(): string {\n  return describeShape({ sides: 5 });\n}\n',
  'docs/shapes.md': '# Shapes\n\n## Shape\n\nSee `Shape` and `describeShape` in src/describe.ts.\n',
};

let root: string;
let db: Database.Database;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'impact-noise-'));
  for (const [path, content] of Object.entries(FILES)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  await buildAsync(root, { onProgress: () => {} });
  db = openDb(join(root, '.monomind', 'monograph.db'), { fileMustExist: true });
}, 60_000);

afterAll(() => {
  if (db) closeDb(db);
  rmSync(root, { recursive: true, force: true });
});

const names = (nodes: Array<{ name: string }>) => nodes.map((n) => n.name).sort();
const impact = (name: string) => getMonographImpact(db, { name, filePath: 'src/shape.ts' });

describe('impact', () => {
  it('lists a document that mentions the symbol apart, not as a caller', () => {
    const result = getMonographImpact(db, { name: 'describeShape', filePath: 'src/describe.ts' });
    expect(names(result.directCallers)).toEqual(['report']);
    expect([...new Set(result.documents.map((d) => d.filePath))]).toEqual(['docs/shapes.md']);
    expect(result.affectedFiles).not.toContain('docs/shapes.md');
  });

  it('does not follow a type reference on to the callers of its user', () => {
    const result = impact('Shape');
    expect(names(result.directCallers)).toEqual(['Square', 'describeShape']);
    const further = result.transitiveCallers.flatMap((t) => t.nodes);
    expect(names(further)).not.toContain('report');
    expect(names(result.typeDependents.flatMap((t) => t.nodes))).toContain('report');
    expect(result.affectedFiles).not.toContain('src/report.ts');
  });

  it('says which direct callers implement, extend or only name the type', () => {
    const result = impact('Shape');
    const kinds = Object.fromEntries(
      result.directCallers.map((n) => [n.name, result.directKinds[n.id]]),
    );
    expect(kinds).toEqual({ Square: 'implements', describeShape: 'type' });
    const polygon = impact('Polygon');
    expect(polygon.directKinds[polygon.directCallers[0]!.id]).toBe('extends');
  });

  it('does not call an extending file an importer with no call traced', () => {
    const result = impact('Polygon');
    expect(result.untracedImporters).not.toContain('src/triangle.ts');
  });

  it('leaves documents out of the direct dependents of a change', () => {
    const { id } = db.prepare("SELECT id FROM nodes WHERE name = 'describeShape'").get() as {
      id: string;
    };
    expect(names(directDependentsOf(db, id))).toEqual(['report']);
  });
});

describe('context', () => {
  it('lists the users of a type', () => {
    const result = getMonographContext(db, { name: 'Shape', filePath: 'src/shape.ts' });
    expect(names(result.typeUsers)).toEqual(['describeShape']);
    expect(result.counts.typeUsers).toBe(1);
    expect(names(result.implementedBy)).toEqual(['Square']);
  });
});
