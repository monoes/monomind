/**
 * Shared types, resource caps, and opt-in gate for `monomind_query_script`
 * (Opportunity 7 — sandboxed code-mode tool composition).
 */

export const QUERY_SCRIPT_TOOL_NAME = 'monomind_query_script';

/** Hard caps enforced across parent, worker, VM, and SQLite helpers. */
export const DEFAULT_TIMEOUT_MS = 2_000;
export const MAX_TIMEOUT_MS = 2_000;
export const MAX_OUTPUT_BYTES = 4_096;
export const MAX_CODE_BYTES = 16 * 1024;
export const MAX_ROW_CAP = 50;
export const MAX_HELPER_CALLS = 64;
export const MAX_IMPACT_DEPTH = 4;
export const MAX_EXCERPT_CHARS = 400;
export const MAX_QUERY_LEN = 1_024;
export const MAX_KG_EDGE_SCAN = 200;

export interface MonographSearchHit {
  id: string;
  name: string;
  label: string;
  filePath: string | null;
  startLine: number | null;
  endLine: number | null;
  score: number;
}

export interface MonographSymbolRef {
  id: string;
  name: string;
  label: string;
  filePath: string | null;
  startLine: number | null;
  endLine: number | null;
  kind?: 'direct' | 'via' | 'value';
}

export interface MonographTestHit {
  filePath: string;
  name: string;
  relation: 'direct' | 'file' | 'transitive';
  tier?: string;
}

export interface MonographImpactSummary {
  node?: {
    id: string;
    name: string;
    label: string;
    filePath: string | null;
    startLine: number | null;
    endLine: number | null;
  };
  riskLevel?: string;
  riskScore?: number;
  affectedFiles?: string[];
  affectedTests?: string[];
  directCallers?: MonographSymbolRef[];
  transitiveCallerCount?: number;
  possiblyIncomplete?: boolean;
  ambiguous?: boolean;
  candidates?: Array<{
    id: string;
    name: string;
    label: string;
    filePath: string | null;
    startLine: number | null;
  }>;
}

export interface SecondBrainHit {
  id: string;
  key: string;
  filePath: string;
  scope: string;
  excerpt: string;
  score: number;
}

export interface MemoryKgSeedHit {
  id: string;
  key: string;
  name: string;
  type: string;
  description: string;
  score: number;
}

export interface MemoryKgTripletHit {
  source: string;
  relation: string;
  target: string;
  fact: string;
  score: number;
  validTo?: number;
}

export interface MemoryKgSearchSummary {
  seeds: MemoryKgSeedHit[];
  triplets: MemoryKgTripletHit[];
}

export type QueryScriptHelperOp =
  | 'monograph.search'
  | 'monograph.callers'
  | 'monograph.callees'
  | 'monograph.tests'
  | 'monograph.impact'
  | 'secondBrain.searchDocs'
  | 'kg.search';

export interface QueryScriptWorkerData {
  code: string;
  monographDbPath: string | null;
  memoryDbPath: string | null;
  globalBrainDbPath: string | null;
  timeoutMs: number;
  maxOutputBytes: number;
  maxHelperCalls: number;
}

export type QueryScriptWorkerMessage =
  | { ready: true }
  | {
      ok: boolean;
      json?: string;
      error?: string;
      helperCalls?: number;
    };

export interface QueryScriptWorkerResult {
  ok: boolean;
  json?: string;
  error?: string;
  helperCalls?: number;
}

export interface QueryScriptRunOptions {
  cwd?: string;
  monographDbPath?: string | null;
  memoryDbPath?: string | null;
  globalBrainDbPath?: string | null;
  timeoutMs?: number;
  maxOutputBytes?: number;
}

export interface QueryScriptResult {
  ok: boolean;
  data?: unknown;
  rawJson?: string;
  bytes?: number;
  durationMs: number;
  helperCalls?: number;
  error?: string;
}

/**
 * Opt-in gate: `monomind_query_script` is OFF by default.
 * Enabled only via `MONOMIND_MCP_QUERY_SCRIPT=1|true` or by including
 * `query-script` / `codemode` in `MONOMIND_MCP_TOOLSETS`.
 */
export function isQueryScriptEnabled(env: Record<string, unknown> = process.env): boolean {
  const flag = env.MONOMIND_MCP_QUERY_SCRIPT;
  if (flag === '1' || flag === 'true') return true;
  const toolsets = typeof env.MONOMIND_MCP_TOOLSETS === 'string' ? env.MONOMIND_MCP_TOOLSETS : '';
  if (!toolsets) return false;
  for (const part of toolsets.split(',')) {
    const token = part.trim().toLowerCase();
    if (token === 'query-script' || token === 'codemode') return true;
  }
  return false;
}
