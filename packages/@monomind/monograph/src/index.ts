export { InvalidGitRefError, validateGitRef } from './analysis/git-ref.js';
export {
  type AiContextOptions,
  type AiContextResult,
  type AiContextTarget,
  injectAiContext,
} from './cli/ai-context.js';
export {
  type AugmentContextOptions,
  type AugmentContextResult,
  augmentContext,
} from './cli/augment.js';
export {
  type DoctorCheck,
  type DoctorResult,
  runDoctor,
} from './cli/doctor.js';
export { generateSkillFiles, type SkillGenResult } from './cli/skill-gen.js';
export {
  COMPILER_CALL_REASON,
  COMPILER_CONFIDENCE_SCORE,
  COMPILER_EVIDENCE_KIND,
  COMPILER_REF_REASON,
  type LoadedTypeScript,
  loadTypeScript,
  resolveWithTypeScript,
  type TsCompilerOptions,
  type TsCompilerReport,
  type TypeScriptLoader,
} from './compiler/index.js';
export { type ModelDtype, missingModelFiles } from './embeddings/model-weights.js';
export {
  type Embedder,
  type EmbeddingStatus,
  type EmbedOptions,
  type EmbedResult,
  embeddingStatus,
  embedPending,
  isEmbeddingComplete,
  type SemanticHit,
  semanticSearch,
} from './embeddings/store.js';
export { createTransformersEmbedder } from './embeddings/transformers-embedder.js';
export { toCanvas } from './export/canvas.js';
export { toCypher } from './export/cypher.js';
export { toGraphml } from './export/graphml.js';
export { toHtml } from './export/html.js';
export { toJson } from './export/json.js';
export { toObsidian } from './export/obsidian.js';
export {
  exportHealthSarif,
  type SarifDocument,
  type SarifHealthFinding,
  type SarifResult,
  type SarifRule,
} from './export/sarif.js';
export { toSvg } from './export/svg.js';
export {
  analyzeDeadCode,
  type DeadCodeReport,
  type DeadSymbol,
  type OrphanFile,
} from './graph/dead-code-report.js';
export { diffSnapshots, type GraphDiff, type GraphSnapshot, snapshotFromDb } from './graph/diff.js';
export { type GroupConfig, type GroupRepo, parseGroupConfig } from './groups/group-config.js';
export { type GroupResult, groupQuery } from './groups/group-search.js';
export {
  type CommunitiesResourceData,
  type CommunityEntry,
  type CommunityMember,
  type EdgeRelationCount,
  type GraphData,
  getCommunitiesResource,
  getGraphResource,
  getProcessesResource,
  getSchemaResource,
  type NodeLabelCount,
  type ProcessEntry,
  type ProcessesResourceData,
  type ProcessStep,
  type SchemaResourceData,
} from './mcp-resources/index.js';
// mcp-tools/graph-query.js re-exported via mcp-tools/index.js to avoid queryGraph duplicate
export {
  type GroupInfo,
  type GroupListResult,
  type GroupRepoInfo,
  getGroupList,
} from './mcp-tools/group-list.js';
export { runGroupQuery } from './mcp-tools/group-query.js';
export { type GroupSyncResult, runGroupSync } from './mcp-tools/group-sync.js';
export {
  type BriefSymbol,
  type ChangedSymbol,
  type ContextList,
  type CypherResult,
  type DirectKind,
  detectMonographChanges,
  explainNoMatch,
  findSymbolPath,
  getCallCoverageNotice,
  getMonographApiImpact,
  getMonographBrief,
  getMonographContext,
  getMonographCypher,
  getMonographImpact,
  getMonographRename,
  getMonographRouteMap,
  getWikiToolResult,
  type ImpactOptions,
  isInstructionFile,
  type MonographApiImpactResult,
  type MonographBrief,
  type MonographContextResult,
  type MonographDetectChangesResult,
  type MonographImpactResult,
  type MonographRenameResult,
  type MonographRouteMapResult,
  type NoMatch,
  type PathHop,
  placeRank,
  productionFirst,
  qualifiedName,
  type RefNode,
  type RiskLevel,
  type RouteMapEntry,
  rankDocuments,
  resolveNode,
  rowsBySymbolId,
  runWikiBuildTool,
  type ServeOptions,
  type ServeResult,
  type SymbolCandidate,
  type SymbolPathInput,
  type SymbolPathResult,
  type SymbolRef,
  serveMonograph,
  symbolRefs,
  type WikiBuildToolInput,
  type WikiBuildToolResult,
  type WikiPage,
  type WikiToolInput,
  type WikiToolResult,
} from './mcp-tools/index.js';
export {
  getMonographNeighbors,
  type MonographNeighborsInput,
  type MonographNeighborsResult,
  type NeighborCandidate,
  type NeighborEntry,
} from './mcp-tools/neighbors.js';
export { getShapeCheck, type ShapeCheckResult } from './mcp-tools/shape-check.js';
export { getToolMap, type ToolEntry } from './mcp-tools/tool-map.js';
export {
  type IndexManifest,
  readManifest,
} from './pipeline/manifest.js';
export {
  type BuildOptions,
  type BuildResult,
  buildAsync,
} from './pipeline/orchestrator.js';
export { missingSourceWarnings } from './pipeline/parse-warnings.js';
export { listDocumentFiles } from './pipeline/phases/scan.js';
export type { PipelineOptions } from './pipeline/types.js';
export {
  listRepos,
  type RepoRegistry,
  type RepoRegistryEntry,
} from './registry/repo-registry.js';
export {
  importScip,
  ScipDecodeError,
  type ScipImportOptions,
  type ScipImportReport,
} from './scip/index.js';
export {
  type FusedSearchOptions,
  searchGraphFused,
} from './search/fused-search.js';
export type {
  GraphSearchOptions,
  GraphSearchResult,
  RetrievalMode,
  SearchScope,
} from './search/hybrid-query.js';
export {
  assessRelevance,
  type RelevanceVerdict,
} from './search/relevance.js';
export {
  installSkillsForPlatform,
  type PlatformSkillConfig,
  type SkillInstallResult,
  type SkillPlatform,
  type SyncSkillInstallResult,
} from './skills/platform-skills.js';
export {
  checkStaleness,
  checkStalenessAsync,
  type IndexFreshnessState,
  type StalenessReport,
} from './staleness/git-staleness.js';
export { recordRefreshFailure } from './staleness/refresh-status.js';
export { filesDifferingFromBuild } from './staleness/worktree-state.js';
export {
  closeDb,
  type MonographDb,
  type OpenDbOptions,
  openDb,
} from './storage/db.js';
export {
  countEdges,
  insertEdge,
  insertEdges,
} from './storage/edge-store.js';
export {
  type FtsResult,
  ftsSearch,
  type HybridSearchResult,
  hybridSearch,
} from './storage/fts-store.js';
export { type GodNodeRow, queryGodNodes } from './storage/god-node-query.js';
export {
  countNodes,
  getNode,
  insertNode,
  type PropertyDef,
} from './storage/node-store.js';
export { type TestCommands, testCommands } from './test-impact/command.js';
export type { AffectedTestsSelection, RankedTest, TestTier } from './test-impact/select.js';
export type { Dependent, UneditedDependents } from './test-impact/unedited-dependents.js';
export {
  type AnnotatedFinding,
  type ComplexityMetrics,
  type CrapScore,
  EDGE_RELATIONS,
  type EdgeConfidence,
  type EdgeRelation,
  type EdgeSource,
  type EvidenceEntry,
  edgeSourceOf,
  type FindingAction,
  type FindingActionType,
  fileId,
  type GodNode,
  type MonographCommunity,
  type MonographEdge,
  type MonographNode,
  NODE_LABELS,
  type NodeLabel,
  type PathNodeKind,
  type PipelineProgress,
  type SuggestedQuestion,
  type SurprisingConnection,
  type SymbolIdParts,
} from './types.js';
export {
  createRebuildQueue,
  describeRebuildEvent,
  type RebuildEvent,
  type RebuildQueue,
  type RebuildQueueOptions,
} from './watch/rebuild-queue.js';
export {
  MonographWatcher,
  type WatchAsyncOptions,
  type WatcherOptions,
} from './watch/watcher.js';
// wiki/wiki-store.js intentionally not re-exported: its WikiPage conflicts with mcp-tools/wiki.ts's WikiPage
