/** What the file scan never reads, shared with the freshness check. */

/**
 * Directories of agent tools: `monomind init` writes its assets there, plus the
 * monograph cache and the agent mail dir — never user source (#404).
 */
export const TOOL_ASSET_DIRS = new Set([
  '.monomind',
  '.claude',
  '.claude-plugin',
  '.agents',
  '.gemini',
  '.kimi-code',
  '.opencode',
  '.codex',
  '.monograph',
  '.mail',
  // pi's extension dir, written by `monomind init` — tool-managed, not user source.
  '.pi',
]);

/** The files `monomind init` writes at the repository root. */
export const INIT_ROOT_FILES = new Set([
  '.mcp.json',
  'AGENTS.md',
  'CLAUDE.md',
  'GEMINI.md',
  'opencode.json',
]);

export const DEFAULT_IGNORE = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  '__pycache__',
  '.cache',
  'coverage',
  'vendor',
  'target',
  '.worktrees',
  '.github',
  '.githooks',
  '.next',
  '.nuxt',
  '.svelte-kit',
  '.turbo',
  '.vercel',
  '.wrangler',
  '.open-next',
  ...TOOL_ASSET_DIRS,
]);

export const GENERATED_PATTERNS = [
  /\.min\.(js|css)$/,
  /\.pb\.go$/,
  /_generated\.ts$/,
  // Monograph's own build output (written to the repo root before #414, and still
  // when a build passes reportPath: 'GRAPH_REPORT.md'). Indexing it feeds a previous build's prose back into the graph as
  // document nodes and edges, compounding on every rebuild.
  /^GRAPH_REPORT\.md$/,
];
