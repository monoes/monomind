/**
 * A Python class is a SQLAlchemy entity only when its file imports SQLAlchemy
 * or it extends `Base` itself, and an entity never makes its class's name
 * ambiguous.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type Database from 'better-sqlite3';
import { getMonographImpact } from '../../src/mcp-tools/impact.js';
import { resolveNode } from '../../src/mcp-tools/resolve-node.js';
import { buildAsync } from '../../src/pipeline/orchestrator.js';
import { closeDb, openDb } from '../../src/storage/db.js';

const FILES: Record<string, string> = {
  'shop/repo.py': `from shop.base import BaseRepo

class MemoryRepo(BaseRepo):
    pass

class Cached(shop.base.RepoBase):
    pass
`,
  'shop/base.py': `class BaseRepo:
    pass
`,
  'shop/tables.py': `from sqlalchemy import Column, Integer
from shop.db import Base, ModelBase

class User(Base):
    id = Column(Integer)

class Order(ModelBase):
    id = Column(Integer)
`,
  'shop/plain.py': `from shop.db import Base

class Invoice(Base):
    pass
`,
};

let root: string;
let db: Database.Database;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'mg-py-entities-'));
  for (const [path, source] of Object.entries(FILES)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), source);
  }
  await buildAsync(root, { codeOnly: true });
  db = openDb(join(root, '.monomind', 'monograph.db'));
});

afterAll(() => {
  closeDb(db);
  rmSync(root, { recursive: true, force: true });
});

describe('Python entities', () => {
  it('takes a class for an entity by its SQLAlchemy import or an exact base', () => {
    const entities = db.prepare("SELECT name FROM nodes WHERE label = 'Entity' ORDER BY name").all();
    expect(entities).toEqual([{ name: 'Invoice' }, { name: 'Order' }, { name: 'User' }]);
  });

  it.each(['MemoryRepo', 'User', 'Invoice'])('resolves %s to its class', (name) => {
    const { row, candidates } = resolveNode(db, { name });
    expect(candidates).toEqual([]);
    expect(row?.label).toBe('Class');
  });

  it('resolves a path:Name id to the class, not its entity', () => {
    const result = getMonographImpact(db, { name: 'shop/tables.py:User' });
    expect(result.ambiguous).toBe(false);
    expect(result.node?.label).toBe('Class');
  });
});
