/**
 * Shared helpers for the rebuild-equivalence suites (#871): a small repo that
 * exercises the pipeline's phases, and a canonical snapshot of the stored graph.
 */
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import { type BuildOptions, buildAsync } from '../../src/pipeline/orchestrator.js';
import { readManifest } from '../../src/pipeline/manifest.js';
import { closeDb, openDb } from '../../src/storage/db.js';

export const FIXTURE: Record<string, string> = {
  'src/shape.ts': `
export interface Shape { area(): number; }
export class Base { describe(): string { return 'shape'; } }
export class Square extends Base implements Shape {
  area(): number { return 4; }
  describe(): string { return 'square ' + this.area(); }
}
`,
  'src/math.ts': `
/** Adds the numbers of a list. */
export function sum(xs: number[]): number {
  return xs.map((x) => x + 1).filter((y) => y > 0).length;
}
export const LIMIT = 10;
export const twice = (n: number) => sum([n, n]);
`,
  'src/app.ts': `
import * as math from './math.js';
import { Square } from './shape.js';
export { twice } from './math.js';
export function main(): number {
  const square = new Square();
  return math.sum([square.area(), math.LIMIT]);
}
`,
  'src/server.ts': `
import { main } from './app.js';
export function listUsers(): number { return main(); }
app.get('/users', listUsers);
server.tool('list_users', listUsers);
`,
  'src/tool.mjs': `
export const SETTINGS = { depth: 2 };
export function runTool() { return SETTINGS.depth; }
`,
  'src/__tests__/math.test.ts': `
import { sum } from '../math.js';
export function checkSum(): number { return sum([1]); }
`,
  'scripts/job.py': `
class Job:
    def run(self):
        return helper()

def helper():
    return 1
`,
  'docs/guide.md': `---
tags: [guide, math]
---
# Guide

The \`sum\` helper and the \`Square\` class. #geometry #math

## Usage

See [[Reference]] and [the reference](reference.md). #geometry
`,
  'docs/reference.md': `# Reference

\`main\` calls \`sum\`. #math #usage
`,
  'docs/notes.txt': 'Plain notes about the project.\n',
  '.claude/agents/mathematician.md': `---
name: mathematician
description: Works on src/math.ts
---
Edit src/math.ts and docs/guide.md.
`,
};

export function writeFiles(repo: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, rel)), { recursive: true });
    writeFileSync(join(repo, rel), content);
  }
}

export function makeRepo(files: Record<string, string> = FIXTURE): string {
  const repo = mkdtempSync(join(tmpdir(), 'monograph-rebuild-'));
  execFileSync('git', ['init', '-q'], { cwd: repo });
  writeFiles(repo, files);
  return repo;
}

export const removeRepo = (repo: string): void => rmSync(repo, { recursive: true, force: true });

export const dbPathOf = (repo: string): string => join(repo, '.monomind', 'monograph.db');

export function withDb<T>(repo: string, fn: (db: ReturnType<typeof openDb>) => T): T {
  const db = openDb(dbPathOf(repo));
  try {
    return fn(db);
  } finally {
    closeDb(db);
  }
}

function canonicalJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalJson);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([k, v]) => [k, canonicalJson(v)]),
  );
}

/** Every stored graph fact, sorted; `community_id` and `properties` included. */
export function snapshot(repo: string) {
  return withDb(repo, (db) => {
    const rows = (sql: string): string[] =>
      (db.prepare(sql).all() as Record<string, unknown>[])
        .map((r) => {
          if (typeof r.properties === 'string') {
            r.properties = canonicalJson(JSON.parse(r.properties));
          }
          return JSON.stringify(r);
        })
        .sort();
    const manifest = readManifest(db);
    return {
      nodes: rows('SELECT * FROM nodes'),
      edges: rows('SELECT * FROM edges'),
      communities: rows('SELECT * FROM communities'),
      summaries: rows('SELECT node_id, text FROM node_summaries_fts'),
      // The name index must follow the nodes table.
      indexed: rows('SELECT id, name, file_path FROM nodes_fts'),
      manifest: manifest && {
        scope: manifest.scope,
        nodes: manifest.nodes,
        edges: manifest.edges,
        summarized: manifest.summarized,
        parseWarnings: manifest.parseWarnings,
      },
    };
  });
}

/** `--force` into an empty database, over a copy of the repo's files. */
export async function cleanSnapshot(repo: string, options: BuildOptions = {}) {
  const copy = mkdtempSync(join(tmpdir(), 'monograph-clean-'));
  try {
    cpSync(repo, copy, {
      recursive: true,
      filter: (src) => !['.monomind', '.git'].includes(relative(repo, src).split(sep)[0]),
    });
    execFileSync('git', ['init', '-q'], { cwd: copy });
    await buildAsync(copy, { ...options, force: true });
    return snapshot(copy);
  } finally {
    removeRepo(copy);
  }
}
