import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { checkNodeVersion, runDoctor } from '../../src/cli/doctor.js';
import { openDb } from '../../src/storage/db.js';

let tempDir: string;

beforeEach(async () => {
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'monograph-doctor-'));
});

afterEach(async () => {
  await fs.rm(tempDir, { recursive: true, force: true });
});

// i-090 / #959: better-sqlite3 13.x requires N-API >= 10 (Node 22.14+, 23.6+, 24+);
// Node releases with N-API < 10 (e.g. 20.19.0, 22.12.0, 23.5.0) segfault on load.
describe('checkNodeVersion', () => {
  it('is ok on v22.14.0, v22.20.0, and v22.22.0 (N-API 10)', () => {
    expect(checkNodeVersion('v22.14.0').status).toBe('ok');
    expect(checkNodeVersion('v22.20.0').status).toBe('ok');
    const check = checkNodeVersion('v22.22.0');
    expect(check.status).toBe('ok');
    expect(check.message).toContain('22.22');
  });

  it('is ok on v23.6.0, v24.21.0, v25.9.0, and v26.0.0', () => {
    expect(checkNodeVersion('v23.6.0').status).toBe('ok');
    expect(checkNodeVersion('v24.21.0').status).toBe('ok');
    expect(checkNodeVersion('v25.9.0').status).toBe('ok');
    expect(checkNodeVersion('v26.0.0').status).toBe('ok');
  });

  it('is not ok on v22.12.0, v22.13.1, or v23.5.0 (N-API < 10)', () => {
    expect(checkNodeVersion('v22.12.0').status).not.toBe('ok');
    expect(checkNodeVersion('v22.13.1').status).not.toBe('ok');
    expect(checkNodeVersion('v23.5.0').status).not.toBe('ok');
  });

  it('warns (not ok, not error) on v20.19.0 — below the floor but not unsupported', () => {
    const check = checkNodeVersion('v20.19.0');
    expect(check.status).toBe('warn');
  });

  it('errors on v16.0.0', () => {
    expect(checkNodeVersion('v16.0.0').status).toBe('error');
  });

  it('openDb refuses to load better-sqlite3 when N-API < 10 (v22.12.0, v23.5.0) and allows v22.20.0 (#959)', () => {
    const realVersion = process.version;
    const realNapi = process.versions.napi;
    try {
      for (const ver of ['v22.12.0', 'v23.5.0']) {
        Object.defineProperty(process, 'version', { value: ver, configurable: true });
        Object.defineProperty(process.versions, 'napi', { value: '9', configurable: true });
        expect(() => openDb(path.join(tempDir, 'monograph.db'))).toThrow(/22\.22\.0/);
      }

      Object.defineProperty(process, 'version', { value: 'v22.20.0', configurable: true });
      Object.defineProperty(process.versions, 'napi', { value: '10', configurable: true });
      const db = openDb(path.join(tempDir, 'monograph.db'));
      db.close();
    } finally {
      Object.defineProperty(process, 'version', { value: realVersion, configurable: true });
      Object.defineProperty(process.versions, 'napi', { value: realNapi, configurable: true });
    }
  });
});

describe('runDoctor', () => {
  it('returns a DoctorResult with checks array and healthy boolean', async () => {
    const result = await runDoctor(tempDir);

    expect(result).toHaveProperty('checks');
    expect(result).toHaveProperty('healthy');
    expect(Array.isArray(result.checks)).toBe(true);
    expect(typeof result.healthy).toBe('boolean');
  });

  it('each check has name, status, and message fields', async () => {
    const result = await runDoctor(tempDir);

    for (const check of result.checks) {
      expect(check).toHaveProperty('name');
      expect(check).toHaveProperty('status');
      expect(check).toHaveProperty('message');
      expect(['ok', 'warn', 'error']).toContain(check.status);
    }
  });

  it('Node version check passes on the current Node.js runtime', async () => {
    const result = await runDoctor(tempDir);

    const nodeCheck = result.checks.find((c) => c.name === 'Node version');
    expect(nodeCheck).toBeDefined();
    // i-090: the package's own engines.node floor is >=22.12.0; the test
    // environment (this repo's CI/dev toolchain, already >=22.12) must pass it.
    expect(nodeCheck!.status).toBe('ok');
    expect(nodeCheck!.message).toMatch(/^v\d+\.\d+\.\d+/);
  });

  it('returns an error check for missing DB file', async () => {
    // No .monomind/monograph.db present in tempDir
    const result = await runDoctor(tempDir);

    const dbCheck = result.checks.find((c) => c.name === 'SQLite DB exists');
    expect(dbCheck).toBeDefined();
    expect(dbCheck!.status).toBe('error');
  });

  it('is not healthy when DB is missing', async () => {
    const result = await runDoctor(tempDir);
    expect(result.healthy).toBe(false);
  });

  it('marks dependent checks as error when DB is missing', async () => {
    const result = await runDoctor(tempDir);

    const readableCheck = result.checks.find((c) => c.name === 'SQLite DB readable');
    const countCheck = result.checks.find((c) => c.name === 'DB node count');

    expect(readableCheck).toBeDefined();
    expect(countCheck).toBeDefined();
    // Both should be errors (skipped due to missing DB)
    expect(readableCheck!.status).toBe('error');
    expect(countCheck!.status).toBe('error');
  });

  it('includes a disk space check', async () => {
    const result = await runDoctor(tempDir);

    const diskCheck = result.checks.find((c) => c.name === 'Disk space');
    expect(diskCheck).toBeDefined();
    // Disk check is either ok or warn (never errors out — platform-safe)
    expect(['ok', 'warn']).toContain(diskCheck!.status);
  });

  it('includes a tree-sitter check', async () => {
    const result = await runDoctor(tempDir);

    const tsCheck = result.checks.find((c) => c.name === 'Tree-sitter');
    expect(tsCheck).toBeDefined();
    expect(['ok', 'warn']).toContain(tsCheck!.status);
  });

  it('is healthy when DB exists and is readable with nodes', async () => {
    // Create a minimal SQLite DB with a nodes table and one row
    const monomindDir = path.join(tempDir, '.monomind');
    await fs.mkdir(monomindDir, { recursive: true });
    const dbPath = path.join(monomindDir, 'monograph.db');

    const Database = (await import('better-sqlite3')).default;
    const db = new Database(dbPath);
    db.exec(`
      CREATE TABLE nodes (
        id TEXT PRIMARY KEY,
        label TEXT,
        name TEXT,
        file_path TEXT,
        community_id INTEGER
      );
      CREATE TABLE edges (id TEXT PRIMARY KEY, source_id TEXT, target_id TEXT, relation TEXT, confidence TEXT, confidence_score REAL);
      CREATE TABLE index_meta (key TEXT PRIMARY KEY, value TEXT);
      CREATE VIRTUAL TABLE IF NOT EXISTS nodes_fts USING fts5(id, name, label, file_path, content=nodes, content_rowid=rowid);
      CREATE TABLE IF NOT EXISTS wiki_pages (id TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS embeddings (node_id TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS communities (id INTEGER PRIMARY KEY, label TEXT);
    `);
    db.prepare("INSERT INTO nodes (id, label, name) VALUES ('n1', 'Function', 'main')").run();
    db.close();

    const result = await runDoctor(tempDir);

    expect(result.healthy).toBe(true);
    const nodeCheck = result.checks.find((c) => c.name === 'DB node count');
    expect(nodeCheck!.status).toBe('ok');
    expect(nodeCheck!.message).toContain('1 nodes');
  });
});
