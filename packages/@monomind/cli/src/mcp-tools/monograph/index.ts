import type { MCPTool } from '../types.js';

// Re-export shared utilities that were previously exported from monograph-tools.ts
export { preferSymbolHits } from './shared.js';

// ── Tool imports ────────────────────────────────────────────────────────────

import {
  monographAgentHistoryTool,
  monographAgentPatternsTool,
  monographAgentRecordTool,
} from './agent-history-tools.js';
import { monographBriefTool } from './brief-tool.js';
import {
  monographBuildTool,
  monographInjectContextTool,
  monographInstallSkillsTool,
  monographSkillGenTool,
  monographWatchStopTool,
  monographWatchTool,
} from './build-tools.js';
import { monographDetectChangesTool } from './detect-changes-tool.js';
import {
  monographCommunityTool,
  monographGroupContractsTool,
  monographGroupListTool,
  monographGroupQueryTool,
  monographGroupStatusTool,
  monographGroupSyncTool,
  monographListReposTool,
  monographSurprisesTool,
} from './group-tools.js';
import {
  monographDoctorTool,
  monographHealthTool,
  monographStalenessTool,
  monographStatsTool,
} from './health-tools.js';
import {
  monographApiImpactTool,
  monographDeadCodeTool,
  monographImpactTool,
  monographRenameTool,
  monographRouteMapTool,
  monographShapeCheckTool,
  monographToolMapTool,
} from './impact-tools.js';
import { guardIndexTool } from './index-guard.js';
import {
  monographAugmentTool,
  monographContextTool,
  monographCypherTool,
  monographGetNodeTool,
  monographGodNodesTool,
  monographNeighborsTool,
  monographQueryTool,
  monographShortestPathTool,
  monographSuggestTool,
} from './query-tools.js';
import { validateArgsTool } from './validate-args.js';
import {
  monographDiffTool,
  monographExportTool,
  monographReportTool,
  monographServeTool,
  monographSnapshotTool,
  monographVisualizeTool,
  monographWikiBuildTool,
  monographWikiTool,
} from './visualize-tools.js';

// ── Tool arrays ─────────────────────────────────────────────────────────────

// Advanced tools are registered (and advertised) under MONOGRAPH_MCP_ADVANCED=1,
// or MONOMIND_MCP_FULL=1 which advertises every tool there is.
const ADVANCED =
  process.env.MONOGRAPH_MCP_ADVANCED === '1' || process.env.MONOMIND_MCP_FULL === '1';

/** Core tools (20): always registered; mcp-client-roster.ts says which are advertised. */
const coreMonographTools: MCPTool[] = [
  monographBuildTool,
  monographQueryTool,
  monographSuggestTool,
  monographBriefTool,
  monographImpactTool,
  monographContextTool,
  monographNeighborsTool,
  monographDeadCodeTool,
  monographStatsTool,
  monographHealthTool,
  monographAugmentTool,
  monographGodNodesTool,
  monographDetectChangesTool,
  monographGetNodeTool,
  monographApiImpactTool,
  monographRouteMapTool,
  monographStalenessTool,
  monographWatchTool,
  monographWatchStopTool,
  monographDoctorTool,
];

/** Advanced tools — gated behind either switch above. */
const advancedMonographTools: MCPTool[] = [
  monographCypherTool,
  monographShortestPathTool,
  monographCommunityTool,
  monographSurprisesTool,
  monographShapeCheckTool,
  monographRenameTool,
  monographToolMapTool,
  monographServeTool,
  monographVisualizeTool,
  monographSnapshotTool,
  monographDiffTool,
  monographReportTool,
  monographExportTool,
  monographWikiTool,
  monographWikiBuildTool,
  monographSkillGenTool,
  monographInstallSkillsTool,
  monographInjectContextTool,
  monographGroupListTool,
  monographGroupQueryTool,
  monographGroupSyncTool,
  monographGroupContractsTool,
  monographGroupStatusTool,
  monographListReposTool,
  monographAgentHistoryTool,
  monographAgentPatternsTool,
  monographAgentRecordTool,
];

/**
 * Full tool list regardless of gating — used by tests that need the advanced
 * set (e.g. monograph_community) even when it isn't exposed over MCP.
 */
export const allMonographTools: MCPTool[] = [...coreMonographTools, ...advancedMonographTools]
  .map(guardIndexTool)
  .map(validateArgsTool);

export const monographTools: MCPTool[] = ADVANCED
  ? allMonographTools
  : allMonographTools.slice(0, coreMonographTools.length);
