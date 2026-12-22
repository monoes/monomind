export const CREATE_NODES = `
CREATE TABLE IF NOT EXISTS nodes (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  name TEXT NOT NULL,
  norm_label TEXT NOT NULL DEFAULT '',
  file_path TEXT,
  start_line INTEGER,
  end_line INTEGER,
  community_id INTEGER,
  is_exported INTEGER NOT NULL DEFAULT 0,
  language TEXT,
  properties TEXT
)`;

export const CREATE_EDGES = `
CREATE TABLE IF NOT EXISTS edges (
  id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL,
  target_id TEXT NOT NULL,
  relation TEXT NOT NULL,
  confidence TEXT NOT NULL DEFAULT 'EXTRACTED',
  confidence_score REAL NOT NULL DEFAULT 1.0,
  weight REAL NOT NULL DEFAULT 1.0,
  reason TEXT,
  evidence TEXT,
  FOREIGN KEY (source_id) REFERENCES nodes(id),
  FOREIGN KEY (target_id) REFERENCES nodes(id)
)`;

export const CREATE_COMMUNITIES = `
CREATE TABLE IF NOT EXISTS communities (
  id INTEGER PRIMARY KEY,
  label TEXT,
  size INTEGER NOT NULL DEFAULT 0,
  cohesion_score REAL NOT NULL DEFAULT 0.0
)`;

export const CREATE_INDEX_META = `
CREATE TABLE IF NOT EXISTS index_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
)`;

export const CREATE_NODES_FTS = `
CREATE VIRTUAL TABLE IF NOT EXISTS nodes_fts USING fts5(
  id UNINDEXED,
  name,
  norm_label,
  file_path,
  label UNINDEXED,
  content='nodes',
  content_rowid='rowid',
  tokenize='trigram'
)`;

/**
 * Natural-language handle on code symbols: the words of a symbol's name, file
 * and leading comment, indexed with stemming so "which agent should handle a
 * task" can reach `pickAgents`. Rebuilt wholesale by the summaries phase;
 * separate from nodes_fts, whose trigram tokenizer cannot stem.
 */
export const CREATE_NODE_SUMMARIES_FTS = `
CREATE VIRTUAL TABLE IF NOT EXISTS node_summaries_fts USING fts5(
  node_id UNINDEXED,
  text,
  tokenize='porter unicode61'
)`;

/**
 * The words of each code symbol's body, with identifiers split (#886). A
 * contentless index: it stores no copy of the source. `node_bodies` maps its
 * rows to nodes (a long body has several). Created by the schema version 3
 * migration, recreated at the start of a build and filled by the summaries phase.
 */
export const CREATE_NODE_BODIES = `
CREATE TABLE IF NOT EXISTS node_bodies (
  rowid INTEGER PRIMARY KEY,
  node_id TEXT NOT NULL
)`;

export const CREATE_NODE_BODIES_FTS = `
CREATE VIRTUAL TABLE IF NOT EXISTS node_bodies_fts USING fts5(
  name,
  summary,
  body,
  content='',
  contentless_delete=1,
  tokenize='porter unicode61'
)`;

/**
 * int8 (x * 127) sentence embeddings of the node_summaries_fts text, one per
 * node, tagged with a hash of the text they were made from. Filled lazily by
 * `embedPending`, never by the build itself.
 */
export const CREATE_NODE_EMBEDDINGS = `
CREATE TABLE IF NOT EXISTS node_embeddings (
  node_id TEXT PRIMARY KEY,
  text_hash TEXT NOT NULL,
  vec BLOB NOT NULL
)`;

export const CREATE_WIKI_PAGES = `
CREATE TABLE IF NOT EXISTS wiki_pages (
  community_id TEXT PRIMARY KEY,
  content TEXT NOT NULL,
  generated_at TEXT NOT NULL
)`;

/**
 * With file_path alone indexed, SQLite answered `file_path = ? AND label = ?`
 * from idx_nodes_label and walked every node of that label (#881). Created by
 * the schema version 2 migration, which also drops the older idx_nodes_file.
 */
export const CREATE_FILE_LABEL_INDEX = `
CREATE INDEX IF NOT EXISTS idx_nodes_file_label ON nodes(file_path, label)`;

export const CREATE_INDEXES = [
  `CREATE INDEX IF NOT EXISTS idx_nodes_label ON nodes(label)`,
  `CREATE INDEX IF NOT EXISTS idx_nodes_norm ON nodes(norm_label)`,
  `CREATE INDEX IF NOT EXISTS idx_nodes_name ON nodes(name)`,
  `CREATE INDEX IF NOT EXISTS idx_nodes_name_nocase ON nodes(name COLLATE NOCASE)`,
  `CREATE INDEX IF NOT EXISTS idx_nodes_name_label ON nodes(name, label) WHERE file_path IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS idx_edges_source ON edges(source_id)`,
  // No index on target_id alone: idx_edges_target_relation below starts with it, so a
  // second one only cost write time and space (removed by schema version 4).
  `CREATE INDEX IF NOT EXISTS idx_edges_relation ON edges(relation)`,
  `CREATE INDEX IF NOT EXISTS idx_edges_confidence ON edges(confidence)`,
  // MONO-6: compound (target_id, relation) index — hottest path for blast-radius
  // queries (reverseBfs in impact.ts:70-72 filters on `target_id + relation IN (...)`).
  // The partial idx_edges_calls_lookup only helps `relation='CALLS'`; this compound
  // index covers the default relations of reverseBfs (CALLS, IMPORTS, REFERENCES,
  // heritage and RE_EXPORTS). Idempotent — safe on pre-existing DBs (CREATE INDEX IF NOT EXISTS).
  `CREATE INDEX IF NOT EXISTS idx_edges_target_relation ON edges(target_id, relation)`,
  `CREATE INDEX IF NOT EXISTS idx_edges_calls_lookup ON edges(source_id, target_id, relation) WHERE relation = 'CALLS'`,
];

export const CREATE_NODE_PROPERTIES = `
CREATE TABLE IF NOT EXISTS node_properties (
  ident TEXT PRIMARY KEY,
  type TEXT NOT NULL CHECK(type IN ('text','number','boolean','date','node-ref','closed')),
  cardinality TEXT NOT NULL DEFAULT 'one' CHECK(cardinality IN ('one','many')),
  view_context TEXT NOT NULL DEFAULT 'all' CHECK(view_context IN ('all','graph','query','never')),
  closed_values TEXT,
  description TEXT,
  queryable INTEGER NOT NULL DEFAULT 1
)`;

export const SEED_NODE_PROPERTIES = `
INSERT OR IGNORE INTO node_properties (ident, type, cardinality, view_context, description, queryable) VALUES
  ('ua_type',       'closed',  'one',  'query', 'Understand-Anything node type',        1),
  ('summary',       'text',    'one',  'all',   'LLM-generated description',            1),
  ('tags',          'text',    'many', 'all',   'Semantic tags from analysis',          1),
  ('complexity',    'closed',  'one',  'query', 'Code complexity rating',               1),
  ('layer',         'closed',  'one',  'graph', 'Architectural layer (community name)', 1),
  ('community_id',  'number',  'one',  'query', 'Community cluster id',                 1),
  ('language',      'text',    'one',  'query', 'Programming language',                 1),
  ('is_exported',   'boolean', 'one',  'query', 'Whether symbol is exported',           1)`;

export const CREATE_SUPPRESSIONS = `
CREATE TABLE IF NOT EXISTS suppressions (
  id TEXT PRIMARY KEY,
  file_path TEXT NOT NULL,
  line INTEGER NOT NULL DEFAULT 0,
  rule TEXT NOT NULL,
  added_at TEXT NOT NULL,
  last_seen_at TEXT
)`;

export const CREATE_FILE_CACHE = `
  CREATE TABLE IF NOT EXISTS file_cache (
    file_path TEXT PRIMARY KEY,
    content_hash TEXT NOT NULL,
    last_parsed INTEGER NOT NULL,
    node_count INTEGER NOT NULL DEFAULT 0,
    edge_count INTEGER NOT NULL DEFAULT 0
  )
`;

export const CREATE_AGENT_INTERACTIONS = `
CREATE TABLE IF NOT EXISTS agent_interactions (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  org_name TEXT,
  agent_type TEXT NOT NULL,
  parent_agent TEXT,
  prompt_summary TEXT,
  result_summary TEXT,
  tokens_in INTEGER NOT NULL DEFAULT 0,
  tokens_out INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0,
  success INTEGER NOT NULL DEFAULT 1,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  timestamp INTEGER NOT NULL,
  metadata TEXT
)`;

export const CREATE_AGENT_INTERACTIONS_IDX = `
CREATE INDEX IF NOT EXISTS idx_agent_interactions_session ON agent_interactions(session_id)`;

export const CREATE_AGENT_INTERACTIONS_ORG_IDX = `
CREATE INDEX IF NOT EXISTS idx_agent_interactions_org ON agent_interactions(org_name)`;

export const CREATE_AGENT_INTERACTIONS_TYPE_IDX = `
CREATE INDEX IF NOT EXISTS idx_agent_interactions_type ON agent_interactions(agent_type)`;

export const CREATE_AGENT_INTERACTIONS_TS_IDX = `
CREATE INDEX IF NOT EXISTS idx_agent_interactions_ts ON agent_interactions(timestamp)`;

export const FTS_SYNC_TRIGGERS = `
CREATE TRIGGER IF NOT EXISTS nodes_fts_insert AFTER INSERT ON nodes BEGIN
  INSERT INTO nodes_fts(rowid, id, name, norm_label, file_path, label)
  VALUES (new.rowid, new.id, new.name, new.norm_label, new.file_path, new.label);
END;
CREATE TRIGGER IF NOT EXISTS nodes_fts_delete AFTER DELETE ON nodes BEGIN
  INSERT INTO nodes_fts(nodes_fts, rowid, id, name, norm_label, file_path, label)
  VALUES ('delete', old.rowid, old.id, old.name, old.norm_label, old.file_path, old.label);
END;
CREATE TRIGGER IF NOT EXISTS nodes_fts_update
AFTER UPDATE OF name, norm_label, file_path, label ON nodes
WHEN old.name IS NOT new.name OR old.norm_label IS NOT new.norm_label
  OR old.file_path IS NOT new.file_path OR old.label IS NOT new.label
BEGIN
  INSERT INTO nodes_fts(nodes_fts, rowid, id, name, norm_label, file_path, label)
  VALUES ('delete', old.rowid, old.id, old.name, old.norm_label, old.file_path, old.label);
  INSERT INTO nodes_fts(rowid, id, name, norm_label, file_path, label)
  VALUES (new.rowid, new.id, new.name, new.norm_label, new.file_path, new.label);
END`;
