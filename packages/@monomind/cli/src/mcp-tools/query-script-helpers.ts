/**
 * Read-only SQLite helper host for `monomind_query_script`.
 *
 * Runs inside the isolated worker thread. Every SQLite database is opened with
 * `{ readonly: true, fileMustExist: true }` and `PRAGMA query_only = ON`, and
 * every query enforces strict row caps and input bounds.
 */

import { existsSync } from 'node:fs';
import {
  getMonographContext,
  getMonographImpact,
  hybridSearch,
  type MonographDb,
  type MonographNode,
} from '@monoes/monograph';
import {
  boundString,
  clampInt,
  openReadOnlyDb,
  runMemoryKgSearch,
  runSecondBrainSearch,
  safeJsonParse,
} from './query-script-memory-helpers.js';
import {
  MAX_IMPACT_DEPTH,
  MAX_ROW_CAP,
  type MonographImpactSummary,
  type MonographSearchHit,
  type MonographSymbolRef,
  type MonographTestHit,
  type QueryScriptHelperOp,
} from './query-script-types.js';

function toSymbolRef(node: MonographNode, kind?: 'direct' | 'via' | 'value'): MonographSymbolRef {
  return {
    id: node.id,
    name: node.name,
    label: node.label,
    filePath: node.filePath ?? null,
    startLine: node.startLine ?? null,
    endLine: node.endLine ?? null,
    ...(kind ? { kind } : {}),
  };
}

const SCOPE_LABELS: Record<string, string[]> = {
  code: [
    'File',
    'Module',
    'Class',
    'Interface',
    'Struct',
    'Enum',
    'Function',
    'Method',
    'TypeAlias',
  ],
  docs: ['Document', 'Section', 'Concept'],
  agents: ['Agent', 'Skill', 'Command'],
};

export interface HelperHostConfig {
  monographDbPath: string | null;
  memoryDbPath: string | null;
  globalBrainDbPath: string | null;
  maxHelperCalls: number;
  deadlineMs: number;
}

export class ReadOnlyQueryHost {
  private monographDb: MonographDb | null = null;
  private memoryDb: MonographDb | null = null;
  private globalBrainDb: MonographDb | null = null;
  private calls = 0;

  constructor(private readonly cfg: HelperHostConfig) {}

  get helperCalls(): number {
    return this.calls;
  }

  dispose(): void {
    for (const db of [this.monographDb, this.memoryDb, this.globalBrainDb]) {
      if (!db) continue;
      try {
        db.close();
      } catch {
        /* ignore close errors */
      }
    }
    this.monographDb = null;
    this.memoryDb = null;
    this.globalBrainDb = null;
  }

  private getMonographDb(): MonographDb {
    if (this.monographDb) return this.monographDb;
    if (!this.cfg.monographDbPath || !existsSync(this.cfg.monographDbPath)) {
      throw new Error('Monograph index not built yet. Run monograph_build first.');
    }
    this.monographDb = openReadOnlyDb(this.cfg.monographDbPath);
    return this.monographDb;
  }

  private getMemoryDb(kind: 'project' | 'global'): MonographDb | null {
    const dbPath = kind === 'global' ? this.cfg.globalBrainDbPath : this.cfg.memoryDbPath;
    if (!dbPath || !existsSync(dbPath)) return null;
    if (kind === 'global') {
      if (!this.globalBrainDb) this.globalBrainDb = openReadOnlyDb(dbPath);
      return this.globalBrainDb;
    }
    if (!this.memoryDb) this.memoryDb = openReadOnlyDb(dbPath);
    return this.memoryDb;
  }

  private resolveTarget(
    db: MonographDb,
    rawTarget: unknown,
  ): { name: string; nodeId?: string; filePath?: string } {
    if (typeof rawTarget === 'string') {
      const value = boundString(rawTarget, 512).trim();
      if (!value) throw new Error('Target symbol name or nodeId must be a non-empty string');
      const byId = db.prepare('SELECT id, name FROM nodes WHERE id = ? LIMIT 1').get(value) as
        | { id: string; name: string }
        | undefined;
      if (byId) return { name: byId.name, nodeId: byId.id };
      return { name: value };
    }
    if (rawTarget && typeof rawTarget === 'object' && !Array.isArray(rawTarget)) {
      const obj = rawTarget as Record<string, unknown>;
      const nodeId = boundString(obj.nodeId, 512).trim() || undefined;
      let name = boundString(obj.name, 512).trim();
      const filePath = boundString(obj.filePath, 1024).trim() || undefined;
      if (!name && nodeId) {
        const row = db.prepare('SELECT name FROM nodes WHERE id = ? LIMIT 1').get(nodeId) as
          | { name: string }
          | undefined;
        if (row) name = row.name;
      }
      if (!name) throw new Error('Target must specify name or a valid nodeId');
      return { name, nodeId, filePath };
    }
    throw new Error('Target must be a symbol name, nodeId string, or { name, nodeId, filePath }');
  }

  private monographSearch(args: unknown[]): MonographSearchHit[] {
    const query = boundString(args[0]).trim();
    if (!query) return [];
    const opts = (args[1] && typeof args[1] === 'object' ? args[1] : {}) as Record<string, unknown>;
    const limit = clampInt(opts.limit, 20, 1, MAX_ROW_CAP);
    const label =
      typeof opts.label === 'string' && opts.label ? boundString(opts.label, 64) : undefined;
    const scopeRaw = opts.scope;
    const labelFilter =
      label ??
      (typeof scopeRaw === 'string' && scopeRaw in SCOPE_LABELS
        ? SCOPE_LABELS[scopeRaw]
        : undefined);
    const db = this.getMonographDb();
    const hits = hybridSearch(db, query, limit, labelFilter);
    return hits.slice(0, limit).map((h) => ({
      id: h.id,
      name: h.name,
      label: h.label,
      filePath: h.filePath ?? null,
      startLine: h.startLine ?? null,
      endLine: h.endLine ?? null,
      score: Number(h.combinedScore.toFixed(4)),
    }));
  }

  private monographCallers(args: unknown[]): MonographSymbolRef[] {
    const db = this.getMonographDb();
    const target = this.resolveTarget(db, args[0]);
    const opts = (args[1] && typeof args[1] === 'object' ? args[1] : {}) as Record<string, unknown>;
    const limit = clampInt(opts.limit, 30, 1, MAX_ROW_CAP);
    const pathFilter = boundString(opts.pathFilter, 256).trim();
    const ctx = getMonographContext(db, { ...target, limit });
    if (!ctx.node) return [];
    const merged: MonographSymbolRef[] = [
      ...ctx.callers.map((n) => toSymbolRef(n, 'direct')),
      ...ctx.viaCallers.map((n) => toSymbolRef(n, 'via')),
      ...ctx.valueReferences.map((n) => toSymbolRef(n, 'value')),
    ];
    const filtered = pathFilter
      ? merged.filter((r) => (r.filePath ?? '').includes(pathFilter))
      : merged;
    return filtered.slice(0, limit);
  }

  private monographCallees(args: unknown[]): MonographSymbolRef[] {
    const db = this.getMonographDb();
    const target = this.resolveTarget(db, args[0]);
    const opts = (args[1] && typeof args[1] === 'object' ? args[1] : {}) as Record<string, unknown>;
    const limit = clampInt(opts.limit, 30, 1, MAX_ROW_CAP);
    const pathFilter = boundString(opts.pathFilter, 256).trim();
    const ctx = getMonographContext(db, { ...target, limit });
    if (!ctx.node) return [];
    const list = ctx.callees.map((n) => toSymbolRef(n));
    const filtered = pathFilter
      ? list.filter((r) => (r.filePath ?? '').includes(pathFilter))
      : list;
    return filtered.slice(0, limit);
  }

  private monographTests(args: unknown[]): MonographTestHit[] {
    const db = this.getMonographDb();
    const target = this.resolveTarget(db, args[0]);
    const opts = (args[1] && typeof args[1] === 'object' ? args[1] : {}) as Record<string, unknown>;
    const limit = clampInt(opts.limit, 30, 1, MAX_ROW_CAP);
    const ctx = getMonographContext(db, { ...target, limit });
    const impact = getMonographImpact(db, { ...target, depth: 3 });
    const seen = new Set<string>();
    const out: MonographTestHit[] = [];
    const push = (hit: MonographTestHit) => {
      if (!hit.filePath || seen.has(hit.filePath) || out.length >= limit) return;
      seen.add(hit.filePath);
      out.push(hit);
    };
    for (const n of ctx.testedBy) {
      push({ filePath: n.filePath ?? n.name, name: n.name, relation: 'direct' });
    }
    for (const n of ctx.fileTests) {
      push({ filePath: n.filePath ?? n.name, name: n.name, relation: 'file' });
    }
    for (const t of impact.rankedTests) {
      push({
        filePath: t.filePath,
        name: t.filePath.split('/').pop() ?? t.filePath,
        relation: 'transitive',
        tier: t.tier,
      });
    }
    return out;
  }

  private monographImpact(args: unknown[]): MonographImpactSummary | null {
    const db = this.getMonographDb();
    const target = this.resolveTarget(db, args[0]);
    const opts = (args[1] && typeof args[1] === 'object' ? args[1] : {}) as Record<string, unknown>;
    const depth = clampInt(opts.depth, 3, 1, MAX_IMPACT_DEPTH);
    const limit = clampInt(opts.limit, 30, 1, MAX_ROW_CAP);
    const impact = getMonographImpact(db, { ...target, depth });
    if (impact.ambiguous) {
      return {
        ambiguous: true,
        candidates: (impact.candidates ?? []).slice(0, 10).map((c) => ({
          id: c.id,
          name: c.name,
          label: c.label,
          filePath: c.filePath ?? null,
          startLine: c.startLine ?? null,
        })),
      };
    }
    if (!impact.node) return null;
    const transitiveCallerCount = impact.transitiveCallers.reduce(
      (sum, g) => sum + g.nodes.length,
      0,
    );
    return {
      node: toSymbolRef(impact.node),
      riskLevel: impact.riskLevel,
      riskScore: Number(impact.riskScore.toFixed(4)),
      affectedFiles: impact.affectedFiles.slice(0, limit),
      affectedTests: impact.affectedTests.slice(0, limit),
      directCallers: impact.directCallers.slice(0, limit).map((n) => toSymbolRef(n, 'direct')),
      transitiveCallerCount,
      possiblyIncomplete: impact.possiblyIncomplete,
    };
  }

  /**
   * Single JSON-in / JSON-out entry point called from inside the VM wrapper.
   * Never throws a host Error into the VM realm.
   */
  dispatch(op: string, argsJson: string): string {
    try {
      if (Date.now() > this.cfg.deadlineMs) {
        return JSON.stringify({ ok: false, error: 'Script timed out (CPU/wall cap exceeded)' });
      }
      this.calls++;
      if (this.calls > this.cfg.maxHelperCalls) {
        return JSON.stringify({
          ok: false,
          error: `Helper call limit exceeded (max ${this.cfg.maxHelperCalls} calls per script)`,
        });
      }
      const args = safeJsonParse<unknown[]>(argsJson, []);
      if (!Array.isArray(args)) {
        return JSON.stringify({ ok: false, error: 'Invalid helper arguments' });
      }
      let data: unknown;
      switch (op as QueryScriptHelperOp) {
        case 'monograph.search':
          data = this.monographSearch(args);
          break;
        case 'monograph.callers':
          data = this.monographCallers(args);
          break;
        case 'monograph.callees':
          data = this.monographCallees(args);
          break;
        case 'monograph.tests':
          data = this.monographTests(args);
          break;
        case 'monograph.impact':
          data = this.monographImpact(args);
          break;
        case 'secondBrain.searchDocs':
          data = runSecondBrainSearch((k) => this.getMemoryDb(k), args);
          break;
        case 'kg.search':
          data = runMemoryKgSearch((k) => this.getMemoryDb(k), args);
          break;
        default:
          return JSON.stringify({ ok: false, error: `Unknown helper op: ${op}` });
      }
      return JSON.stringify({ ok: true, data });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return JSON.stringify({ ok: false, error: msg });
    }
  }
}
