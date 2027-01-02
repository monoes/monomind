import { assertNodeFloorForNativeSqlite } from '../utils/node-version.mjs';
import {
  type AgentInfo,
  type HelloFields,
  type MeshMessage,
  type MessageKind,
  type Presence,
  parseOrgMeshAddr,
  type WhoFilter,
} from './protocol.js';

/** Live registrations one process may hold, and across the whole host. */
const MAX_LIVE_PER_PID = 64;
const MAX_LIVE_TOTAL = 5000;
/** Rows `list` returns when the caller gives no limit. */
export const DEFAULT_LIST_LIMIT = 200;
/** Rows kept for agents that left, whatever their age: a flood of hello/bye cannot grow the table. */
const MAX_GONE_ROWS = 1000;
/** How long a row stays in the table (and in `includeGone` listings) after the agent left. */
const GONE_RETENTION_MS = 24 * 60 * 60 * 1000;
/** Unread messages one agent may have waiting; further sends are refused until it reads. */
const MAX_UNREAD_PER_AGENT = 500;
/** How long a message is kept, read or not. */
const MESSAGE_RETENTION_MS = 24 * 60 * 60 * 1000;

export class StoreError extends Error {
  constructor(
    readonly code: 'ALIAS_TAKEN' | 'LIMIT' | 'INBOX_FULL',
    message: string,
  ) {
    super(message);
    this.name = 'StoreError';
  }
}

interface Stmt {
  run(...args: unknown[]): { changes: number };
  all(...args: unknown[]): unknown[];
  get(...args: unknown[]): unknown;
}
interface Db {
  exec(sql: string): void;
  prepare(sql: string): Stmt;
  pragma(s: string): unknown;
  close(): void;
}

interface Row {
  addr: string;
  alias: string | null;
  tier: HelloFields['tier'];
  runtime: string;
  pid: number;
  project: string;
  project_path: string;
  task: string | null;
  capabilities: string;
  tags: string;
  parent: string | null;
  status: Presence;
  last_seen: number;
  joined_at: number;
  key_hash: string | null;
  nonce_hash: string | null;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS agents (
  addr TEXT PRIMARY KEY,
  alias TEXT,
  tier TEXT NOT NULL,
  runtime TEXT NOT NULL,
  pid INTEGER NOT NULL,
  project TEXT NOT NULL,
  project_path TEXT NOT NULL,
  task TEXT,
  capabilities TEXT NOT NULL,
  tags TEXT NOT NULL,
  parent TEXT,
  status TEXT NOT NULL,
  last_seen INTEGER NOT NULL,
  joined_at INTEGER NOT NULL,
  key_hash TEXT,
  nonce_hash TEXT
);
CREATE INDEX IF NOT EXISTS agents_project_status ON agents(project, status);
CREATE INDEX IF NOT EXISTS agents_status_seen ON agents(status, last_seen);
CREATE TABLE IF NOT EXISTS messages (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  from_addr TEXT NOT NULL,
  to_addr TEXT NOT NULL,
  kind TEXT NOT NULL,
  body TEXT NOT NULL,
  reply_to INTEGER,
  ts INTEGER NOT NULL,
  read INTEGER NOT NULL DEFAULT 0,
  msg_id TEXT,
  read_id TEXT,
  to_target TEXT,
  thread_root INTEGER,
  hop_count INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS messages_inbox ON messages(to_addr, read, seq);
PRAGMA user_version = 1;
`;

function toInfo(r: Row): AgentInfo {
  const addr = r.addr.split('/');
  return {
    addr: r.addr,
    tier: r.tier,
    runtime: r.runtime,
    pid: r.pid,
    project: r.project,
    projectPath: r.project_path,
    sessionId: addr[2],
    ...(addr[3] ? { agentId: addr[3] } : {}),
    ...(r.alias ? { alias: r.alias } : {}),
    ...(r.task ? { task: r.task } : {}),
    capabilities: JSON.parse(r.capabilities) as string[],
    tags: JSON.parse(r.tags) as string[],
    ...(r.parent ? { parent: r.parent } : {}),
    status: r.status,
    lastSeen: r.last_seen,
    joinedAt: r.joined_at,
  };
}

/** Sole-writer presence store. Only the hub opens it. */
export class MeshStore {
  private constructor(private readonly db: Db) {}

  static async open(file: string): Promise<MeshStore> {
    assertNodeFloorForNativeSqlite('for better-sqlite3 (mesh store)');
    // better-sqlite3 is an `export =` CJS module: the constructor is on `.default`.
    const mod = await import('better-sqlite3');
    const Database = (mod as unknown as { default: new (path: string) => Db }).default;
    const db = new Database(file);
    db.pragma('journal_mode = WAL');
    db.exec(SCHEMA);
    // Databases made before these columns existed.
    for (const column of [
      'agents ADD COLUMN key_hash TEXT',
      'agents ADD COLUMN nonce_hash TEXT',
      'messages ADD COLUMN msg_id TEXT',
      'messages ADD COLUMN read_id TEXT',
      'messages ADD COLUMN to_target TEXT',
      'messages ADD COLUMN thread_root INTEGER',
      'messages ADD COLUMN hop_count INTEGER NOT NULL DEFAULT 0',
    ]) {
      try {
        db.exec(`ALTER TABLE ${column}`);
      } catch {
        /* the column already exists */
      }
    }
    // After the columns: on an older database they do not exist while SCHEMA runs.
    db.exec(`CREATE INDEX IF NOT EXISTS messages_sent ON messages(from_addr, msg_id)`);
    return new MeshStore(db);
  }

  upsertAgent(addr: string, h: HelloFields, now: number): void {
    const live = this.db
      .prepare(
        `SELECT COUNT(*) AS total, COALESCE(SUM(pid = ?), 0) AS mine FROM agents
         WHERE status != 'gone' AND addr != ?`,
      )
      .get(h.pid, addr) as { total: number; mine: number };
    if (live.mine >= MAX_LIVE_PER_PID || live.total >= MAX_LIVE_TOTAL) {
      throw new StoreError('LIMIT', 'too many live registrations');
    }
    if (h.alias) {
      const taken = this.db
        .prepare(
          `SELECT addr FROM agents WHERE project = ? AND alias = ? AND status != 'gone' AND addr != ?`,
        )
        .get(h.project, h.alias, addr);
      if (taken) {
        throw new StoreError('ALIAS_TAKEN', `alias "${h.alias}" is in use in project ${h.project}`);
      }
    }
    this.db
      .prepare(
        `INSERT INTO agents (addr, alias, tier, runtime, pid, project, project_path, task, capabilities, tags, parent, status, last_seen, joined_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)
         ON CONFLICT(addr) DO UPDATE SET
           alias = excluded.alias, tier = excluded.tier, runtime = excluded.runtime, pid = excluded.pid,
           project_path = excluded.project_path, task = excluded.task, capabilities = excluded.capabilities,
           tags = excluded.tags, parent = excluded.parent, status = 'active', last_seen = excluded.last_seen`,
      )
      .run(
        addr,
        h.alias ?? null,
        h.tier,
        h.runtime,
        h.pid,
        h.project,
        h.projectPath,
        h.task ?? null,
        JSON.stringify(h.capabilities),
        JSON.stringify(h.tags),
        h.parent ?? null,
        now,
        now,
      );
  }

  /** Remembers who owns a live address. Only a hash is stored, never the key itself. */
  setKeyHash(addr: string, hash: string, nonceHash?: string): void {
    this.db
      .prepare(`UPDATE agents SET key_hash = ?, nonce_hash = ? WHERE addr = ?`)
      .run(hash, nonceHash ?? null, addr);
  }

  /** Hash of the nonce the current owner registered with, if it sent one. */
  nonceHashOf(addr: string): string | undefined {
    const r = this.db
      .prepare(`SELECT nonce_hash FROM agents WHERE addr = ? AND status != 'gone'`)
      .get(addr) as { nonce_hash: string | null } | undefined;
    return r?.nonce_hash ?? undefined;
  }

  /** The owner's key hash, or undefined when the address is free (unknown, gone, or never keyed). */
  keyHashOf(addr: string): string | undefined {
    const r = this.db
      .prepare(`SELECT key_hash FROM agents WHERE addr = ? AND status != 'gone'`)
      .get(addr) as { key_hash: string | null } | undefined;
    return r?.key_hash ?? undefined;
  }

  /** False when the agent is unknown or already gone (the caller must re-register). */
  heartbeat(addr: string, now: number, task?: string): boolean {
    const r = this.db
      .prepare(
        `UPDATE agents SET status = 'active', last_seen = ?, task = COALESCE(?, task)
         WHERE addr = ? AND status != 'gone'`,
      )
      .run(now, task ?? null, addr);
    return r.changes > 0;
  }

  bye(addr: string): void {
    this.db.prepare(`UPDATE agents SET status = 'gone' WHERE addr = ?`).run(addr);
  }

  sweep(
    now: number,
    staleMs: number,
    goneMs: number,
    isAlive: (pid: number) => boolean,
    pruneGoneMs = GONE_RETENTION_MS,
  ): { stale: string[]; gone: string[] } {
    this.db
      .prepare(`DELETE FROM agents WHERE status = 'gone' AND last_seen < ?`)
      .run(now - pruneGoneMs);
    this.db.prepare(`DELETE FROM messages WHERE ts < ?`).run(now - MESSAGE_RETENTION_MS);
    const rows = this.db
      .prepare(`SELECT addr, pid, status, last_seen FROM agents WHERE status != 'gone'`)
      .all() as Pick<Row, 'addr' | 'pid' | 'status' | 'last_seen'>[];
    const out = { stale: [] as string[], gone: [] as string[] };
    const setStatus = this.db.prepare(`UPDATE agents SET status = ? WHERE addr = ?`);
    for (const r of rows) {
      const age = now - r.last_seen;
      if (!isAlive(r.pid) || age >= goneMs) {
        setStatus.run('gone', r.addr);
        out.gone.push(r.addr);
      } else if (age >= staleMs && r.status === 'active') {
        setStatus.run('stale', r.addr);
        out.stale.push(r.addr);
      }
    }
    // However recent, only the newest MAX_GONE_ROWS departed agents are kept.
    this.db
      .prepare(
        `DELETE FROM agents WHERE status = 'gone' AND addr NOT IN
           (SELECT addr FROM agents WHERE status = 'gone' ORDER BY last_seen DESC, addr DESC LIMIT ?)`,
      )
      .run(MAX_GONE_ROWS);
    return out;
  }

  list(filter: Partial<WhoFilter> = {}, limit = DEFAULT_LIST_LIMIT): AgentInfo[] {
    const where: string[] = [];
    const args: unknown[] = [];
    const eq = (column: string, value: string | undefined) => {
      if (!value) return;
      where.push(`${column} = ?`);
      args.push(value);
    };
    eq('project', filter.project);
    eq('tier', filter.tier);
    eq('status', filter.status);
    if (!filter.status && !filter.includeGone) where.push(`status != 'gone'`);
    eq('parent', filter.parent);
    if (filter.capability) {
      where.push('EXISTS (SELECT 1 FROM json_each(capabilities) WHERE value = ?)');
      args.push(filter.capability);
    }
    if (filter.tag) {
      where.push('EXISTS (SELECT 1 FROM json_each(tags) WHERE value = ?)');
      args.push(filter.tag);
    }
    const sql = `SELECT * FROM agents ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
                 ORDER BY joined_at, addr LIMIT ?`;
    return (this.db.prepare(sql).all(...args, limit) as Row[]).map(toInfo);
  }

  /** The live address `to` names: a full address, an alias in `project`, or `org:<name>/<role>`. */
  resolve(project: string, to: string): string | undefined {
    const orgTarget = parseOrgMeshAddr(to);
    if (orgTarget) {
      const orgTag = `org:${orgTarget.org}`;
      const roleTag = `org:${orgTarget.org}/${orgTarget.role}`;
      const row = this.db
        .prepare(
          `SELECT addr FROM agents
           WHERE status != 'gone'
             AND EXISTS (SELECT 1 FROM json_each(tags) WHERE value IN (?, ?))
           ORDER BY (project = ?) DESC, joined_at DESC
           LIMIT 1`,
        )
        .get(roleTag, orgTag, project) as { addr: string } | undefined;
      return row?.addr;
    }
    const row = (
      to.includes('/')
        ? this.db.prepare(`SELECT addr FROM agents WHERE addr = ? AND status != 'gone'`).get(to)
        : this.db
            .prepare(`SELECT addr FROM agents WHERE project = ? AND alias = ? AND status != 'gone'`)
            .get(project, to)
    ) as { addr: string } | undefined;
    return row?.addr;
  }

  /** The project an address belongs to, or undefined when it is not registered. */
  projectOf(addr: string): string | undefined {
    const r = this.db.prepare(`SELECT project FROM agents WHERE addr = ?`).get(addr) as
      | { project: string }
      | undefined;
    return r?.project;
  }

  /**
   * The message `from` already sent under `msgId`, if any. The id is remembered as long as the
   * message is (MESSAGE_RETENTION_MS), also across hub restarts.
   */
  sentAs(from: string, msgId: string): { seq: number; to: string } | undefined {
    return this.db
      .prepare(
        `SELECT seq, to_addr AS "to" FROM messages WHERE from_addr = ? AND msg_id = ? LIMIT 1`,
      )
      .get(from, msgId) as { seq: number; to: string } | undefined;
  }

  addMessage(
    from: string,
    to: string,
    kind: MessageKind,
    body: string,
    now: number,
    replyTo?: number,
    msgId?: string,
    toTarget?: string,
  ): number {
    const unread = this.db
      .prepare(`SELECT COUNT(*) AS n FROM messages WHERE to_addr = ? AND read = 0`)
      .get(to) as { n: number };
    if (unread.n >= MAX_UNREAD_PER_AGENT) {
      throw new StoreError('INBOX_FULL', 'recipient has too many unread messages');
    }
    let threadRoot: number | null = null;
    let hopCount = 0;
    if (replyTo !== undefined) {
      const parent = this.db
        .prepare(`SELECT seq, thread_root, hop_count FROM messages WHERE seq = ?`)
        .get(replyTo) as { seq: number; thread_root: number | null; hop_count: number } | undefined;
      if (parent) {
        threadRoot = parent.thread_root ?? parent.seq;
        hopCount = (parent.hop_count ?? 0) + 1;
      } else {
        threadRoot = replyTo;
        hopCount = 1;
      }
    }
    this.db
      .prepare(
        `INSERT INTO messages (from_addr, to_addr, kind, body, reply_to, ts, msg_id, to_target, thread_root, hop_count)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        from,
        to,
        kind,
        body,
        replyTo ?? null,
        now,
        msgId ?? null,
        toTarget ?? null,
        threadRoot,
        hopCount,
      );
    const r = this.db.prepare(`SELECT last_insert_rowid() AS seq`).get() as { seq: number };
    return r.seq;
  }

  /**
   * Oldest unread first, none newer than `upTo`; marks them read unless `peek`. A repeated
   * `readId` (a retry whose first reply was lost) gets the messages that id already marked instead
   * of the next ones.
   */
  takeInbox(
    addr: string,
    limit: number,
    peek: boolean,
    readId?: string,
    upTo = Number.MAX_SAFE_INTEGER,
    kind?: MessageKind,
  ): { messages: MeshMessage[]; more: number } {
    const kindSql = kind ? ' AND m.kind = ?' : '';
    const kindArgs = kind ? [kind] : [];
    const select = (where: string, ...args: unknown[]) =>
      this.db
        .prepare(
          `SELECT m.seq, m.from_addr, m.kind, m.body, m.reply_to, m.ts, m.to_target,
                  m.thread_root, m.hop_count, a.alias AS from_alias
           FROM messages m LEFT JOIN agents a ON a.addr = m.from_addr
           WHERE m.to_addr = ? AND ${where} ORDER BY m.seq LIMIT ?`,
        )
        .all(addr, ...args) as Array<{
        seq: number;
        from_addr: string;
        kind: MessageKind;
        body: string;
        reply_to: number | null;
        ts: number;
        to_target: string | null;
        thread_root: number | null;
        hop_count: number | null;
        from_alias: string | null;
      }>;
    const taken =
      readId && !peek ? select(`m.read_id = ?${kindSql}`, readId, ...kindArgs, limit) : [];
    const rows =
      taken.length > 0
        ? taken
        : select(`m.read = 0 AND m.seq <= ?${kindSql}`, upTo, ...kindArgs, limit + 1);
    const page = rows.slice(0, limit);
    // 1 when unread messages remain beyond this page.
    const more =
      taken.length > 0
        ? select(`m.read = 0${kindSql}`, ...kindArgs, 1).length
        : rows.length - page.length;
    if (taken.length === 0 && !peek && page.length > 0) {
      const mark = this.db.prepare(`UPDATE messages SET read = 1, read_id = ? WHERE seq = ?`);
      for (const m of page) mark.run(readId ?? null, m.seq);
    }
    return {
      messages: page.map((m) => ({
        seq: m.seq,
        from: m.from_addr,
        ...(m.from_alias ? { fromAlias: m.from_alias } : {}),
        kind: m.kind,
        body: m.body,
        ...(m.reply_to ? { replyTo: m.reply_to } : {}),
        ts: m.ts,
        ...(m.to_target ? { toTarget: m.to_target } : {}),
        threadId: m.thread_root ?? m.seq,
        hopCount: m.hop_count ?? 0,
      })),
      more,
    };
  }

  liveCount(): number {
    const r = this.db.prepare(`SELECT COUNT(*) AS n FROM agents WHERE status != 'gone'`).get() as {
      n: number;
    };
    return r.n;
  }

  close(): void {
    this.db.close();
  }
}
