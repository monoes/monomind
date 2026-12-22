/**
 * MCP Tools Index for CLI
 *
 * Re-exports all tool definitions for use within the CLI package.
 */

export { agentTools } from './agent-tools.js';
export { analyzeTools } from './analyze-tools.js';
export { browserTools } from './browser-tools.js';
// GLU-07: captures as MCP resources — the `capture://` scheme, its listing,
// its reads, and the tools that expose the same thing to clients that do not
// implement resources.
export { captureResourceTools } from './capture-resource-tools.js';
export {
  buildCaptureUri,
  CAPTURE_URI_TEMPLATE,
  captureLibraryIndex,
  captureUriFor,
  isCaptureUri,
  listCaptureResources,
  loadCaptureDocuments,
  parseCaptureUri,
} from './capture-resources.js';
export { claimsTools } from './claims-tools.js';
export { configTools } from './config-tools.js';
export { embeddingsTools } from './embeddings-tools.js';
export { githubTools } from './github-tools.js';
export { guidanceTools } from './guidance-tools.js';
export { hooksTools } from './hooks-tools.js';
export { knowledgeTools } from './knowledge-tools.js';
export { memoryTools } from './memory-tools.js';
export { meshTools } from './mesh-tools.js';
export { monographTools } from './monograph-tools.js';
export { monomindTools } from './monomind-tools.js';
export { performanceTools } from './performance-tools.js';
export { pickTools } from './pick-tools.js';
export { platformsTools } from './platforms-tools.js';
export {
  isQueryScriptEnabled,
  monomindQueryScriptTool,
  runQueryScript,
} from './query-script-tools.js';
export { handleResourceMethod, listResources, readResource } from './resource-router.js';
export { securityTools } from './security-tools.js';
export { sessionTools } from './session-tools.js';
// V2 Compatibility tools
export { systemTools } from './system-tools.js';
export { taskTools } from './task-tools.js';
export { terminalTools } from './terminal-tools.js';
export { transferTools } from './transfer-tools.js';
export type { MCPTool, MCPToolInputSchema, MCPToolResult } from './types.js';
