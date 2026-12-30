/**
 * MCP 2026-07-28 ("modern", stateless) additions for the stdio entry points.
 *
 * Dependency-free on purpose: bin/cli.js (the fast path a bare
 * `monomind mcp start` runs) imports it from dist/ and must stay cheap.
 *
 * Everything here is additive. The `initialize` handshake is untouched, so
 * legacy clients keep working; a modern client that skips it is served
 * statelessly. Spec: modelcontextprotocol.io/specification/2026-07-28
 * (basic/versioning, server/discover, server/utilities/caching).
 */

export const MODERN_PROTOCOL_VERSION = '2026-07-28';
export const SUPPORTED_MODERN_VERSIONS = [MODERN_PROTOCOL_VERSION];

/**
 * Versions the `initialize` handshake speaks, newest first. Kept equal to
 * @monoes/mcp's SUPPORTED_PROTOCOL_VERSIONS (server-core.ts) by a test: that
 * package is an optional dependency, too heavy to load on the stdio path.
 */
export const SUPPORTED_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

/** The client's requested `initialize` version when supported, else the newest. */
export function negotiateProtocolVersion(requested: unknown): string {
  return typeof requested === 'string' && SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
    ? requested
    : SUPPORTED_PROTOCOL_VERSIONS[0];
}

/** JSON-RPC code for UnsupportedProtocolVersionError (spec range -32020..-32099). */
export const UNSUPPORTED_PROTOCOL_VERSION = -32022;

const VERSION_META_KEY = 'io.modelcontextprotocol/protocolVersion';
const SERVER_INFO_META_KEY = 'io.modelcontextprotocol/serverInfo';

/**
 * Caching hints (SEP-2549). The tool roster is fixed for the life of a stdio
 * process and identical for every caller, so "public"; the TTL stays short
 * because this server cannot push list_changed to a stateless client.
 */
export const CACHE_TTL_MS = 60_000;

export type CacheScope = 'public' | 'private';

/** `resources/read` returns local user data, so callers pass 'private' for it. */
export function withCacheHints<T extends object>(
  result: T,
  cacheScope: CacheScope = 'public',
): T & { ttlMs: number; cacheScope: CacheScope } {
  return { ...result, ttlMs: CACHE_TTL_MS, cacheScope };
}

interface ServerIdentity {
  name: string;
  version: string;
}

/** Server-level instructions sent in `initialize` and `server/discover` so hosts
 *  that defer tool schemas know what this server offers and which tools to start with. */
export const MCP_SERVER_INSTRUCTIONS = [
  'Monomind provides local codebase intelligence (Monograph), persistent memory, Second Brain document search, and agent/skill routing for this workspace.',
  '- Code graph: start unfamiliar or multi-file tasks with `monograph_brief` (entry points, callers, tests, covering docs); use `monograph_impact` before edits to check callers and tests to run; use `monograph_query` and `monograph_context` for specific symbols.',
  '- Routing: call `pick` to choose the best installed agent or skill for a task (`org_skill_show` reads an org skill).',
  '- Memory & docs: use `memory_kg_search` to recall prior decisions/facts (`memory_feedback` to rate results, `memory_kg_ingest` to save durable insights) and `knowledge_search` to search indexed Second Brain docs.',
  '- More tools: call `monomind_tool_search` to discover additional non-core tools (orgs, mesh, security, browser) on demand.',
].join('\n');

export function buildDiscoverResult(
  serverInfo: ServerIdentity,
  capabilities: Record<string, unknown>,
  instructions?: string,
) {
  return withCacheHints({
    resultType: 'complete',
    supportedVersions: SUPPORTED_MODERN_VERSIONS,
    capabilities,
    ...(instructions ? { instructions } : {}),
    _meta: { [SERVER_INFO_META_KEY]: serverInfo },
  });
}

/**
 * True when params declare a supported modern protocol version in `_meta`.
 * Legacy requests (no version key in `_meta`) return false so their replies
 * keep their original shape.
 */
export function isModernRequest(params: unknown): boolean {
  const meta = (params as { _meta?: Record<string, unknown> } | null | undefined)?._meta;
  if (!meta || typeof meta !== 'object' || !(VERSION_META_KEY in meta)) return false;
  const requested = meta[VERSION_META_KEY];
  return typeof requested === 'string' && SUPPORTED_MODERN_VERSIONS.includes(requested);
}

/**
 * A request that declares a modern protocol version this server does not
 * implement must get UnsupportedProtocolVersionError. Requests that carry no
 * such declaration (every legacy client) return null and are served as before.
 */
export function checkRequestedVersion(
  params: unknown,
): { code: number; message: string; data: { supported: string[]; requested: unknown } } | null {
  const meta = (params as { _meta?: Record<string, unknown> } | null | undefined)?._meta;
  if (!meta || typeof meta !== 'object' || !(VERSION_META_KEY in meta)) return null;
  const requested = meta[VERSION_META_KEY];
  if (typeof requested === 'string' && SUPPORTED_MODERN_VERSIONS.includes(requested)) return null;
  return {
    code: UNSUPPORTED_PROTOCOL_VERSION,
    message: 'Unsupported protocol version',
    data: { supported: SUPPORTED_MODERN_VERSIONS, requested },
  };
}
