export { classifyContent, classifyFile, type FileType } from './analysis/file-classifier.js';
export { InvalidGitRefError, validateGitRef } from './analysis/git-ref.js';
export {
  compareShapes,
  extractAccessedKeys,
  extractHandlerReturnKeys,
  type RouteShape,
} from './analysis/shape-extractor.js';
export {
  type AugmentCache,
  type AugmentCacheOptions,
  createAugmentCache,
  globalAugmentCache,
} from './cache/augment-cache.js';
export {
  type CacheEntry,
  EXTRACTION_CACHE_VERSION,
  ExtractionCache,
  type FileStamp,
  type ParsedFrom,
} from './cache/extraction-cache.js';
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
export { checkNodeVersion, type DoctorCheck, type DoctorResult, runDoctor } from './cli/doctor.js';
export { createEvalServer, type EvalServerHandle, type SearchResult } from './cli/eval-server.js';
export { generateSkillFiles, type SkillGenResult } from './cli/skill-gen.js';
export { type ModelDtype, missingModelFiles } from './embeddings/model-weights.js';
export {
  type Embedder,
  type EmbeddingStatus,
  type EmbedOptions,
  type EmbedResult,
  embeddingStatus,
  embedPending,
  quantize,
  type SemanticHit,
  semanticSearch,
} from './embeddings/store.js';
export {
  createTransformersEmbedder,
  EMBEDDING_MODEL,
  isModelCached,
} from './embeddings/transformers-embedder.js';
export {
  type AdjacencyMatrix,
  adjacencyMatrixToCsv,
  buildAdjacencyMatrix,
  buildAdjacencyMatrixFromDb,
} from './export/adjacency-matrix.js';
export { toCanvas } from './export/canvas.js';
export { type CsvExport, toCsv } from './export/csv.js';
export { toCypher } from './export/cypher.js';
export { toGraphml } from './export/graphml.js';
export { toHtml } from './export/html.js';
export { toJson } from './export/json.js';
export { toMermaid } from './export/mermaid.js';
export { toObsidian } from './export/obsidian.js';
export {
  exportHealthSarif,
  exportSarif,
  type SarifDocument,
  type SarifHealthFinding,
  type SarifResult,
  type SarifRule,
} from './export/sarif.js';
export { toSvg } from './export/svg.js';
export {
  type DeadCodeNode,
  detectDeadCode,
  detectDeadCodeNodes,
  formatDeadCode,
} from './graph/dead-code.js';
export {
  analyzeDeadCode,
  type DeadCodeReport,
  type DeadSymbol,
  type OrphanFile,
} from './graph/dead-code-report.js';
export { diffSnapshots, type GraphDiff, type GraphSnapshot, snapshotFromDb } from './graph/diff.js';
export { loadGraphFromDb, loadGraphFromEdges } from './graph/loader.js';
export {
  buildContractLinks,
  type ContractLink,
  extractHttpContracts,
  type HttpContract,
  loadContractRegistry,
  saveContractRegistry,
} from './groups/contract-registry.js';
export { type GroupConfig, type GroupRepo, parseGroupConfig } from './groups/group-config.js';
export { type GroupResult, groupQuery } from './groups/group-search.js';
export { type GroupSyncResult, syncGroup } from './groups/group-sync.js';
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
export { runGroupSync } from './mcp-tools/group-sync.js';
export {
  type BriefSymbol,
  type ChangedSymbol,
  type ContextList,
  type CypherResult,
  callCoverageNotice,
  computeRiskLevel,
  type DirectKind,
  detectMonographChanges,
  directDependentsOf,
  explainNoMatch,
  findSymbolPath,
  formatCypherResult,
  getCallCoverageNotice,
  getMonographApiImpact,
  getMonographBrief,
  getMonographContext,
  getMonographCypher,
  getMonographCypherText,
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
  monographImpact,
  type NoMatch,
  type PathHop,
  placeRank,
  productionFirst,
  qualifiedName,
  type RefNode,
  type RiskLevel,
  type RouteMapEntry,
  rankDocuments,
  readRepoFile,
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
  symbolPathId,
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
export {
  type MonographQueryOutput,
  monographQueryTool,
  type QueryResult,
} from './mcp-tools/query.js';
export { getShapeCheck, type ShapeCheckResult } from './mcp-tools/shape-check.js';
export { getToolMap, type ToolEntry } from './mcp-tools/tool-map.js';
export {
  extractSymbolsForLanguage,
  LANGUAGE_EXTENSIONS,
  type SupportedLanguage,
  type SymbolExtract,
} from './parsers/language-parsers.js';
export { type IndexManifest, readManifest, writeManifest } from './pipeline/manifest.js';
export {
  type BuildOptions,
  type BuildResult,
  buildAsync,
  buildIncrementalAsync,
} from './pipeline/orchestrator.js';
export { missingSourceWarnings } from './pipeline/parse-warnings.js';
export {
  detectFrameworks,
  type FrameworkDetectOutput,
  frameworkDetectPhase,
  type PrimaryLanguage,
  type SupportedFramework,
} from './pipeline/phases/framework-detect.js';
export {
  buildPackageIndex,
  detectWorkspacePackages,
  type ImportResolverOutput,
  importResolverPhase,
  resolveWorkspaceImport,
  resolveWorkspaceImportFromIndex,
  type WorkspacePackage,
} from './pipeline/phases/import-resolver.js';
export { listDocumentFiles } from './pipeline/phases/scan.js';
export {
  type WildcardSynthesisOutput,
  wildcardSynthesisPhase,
} from './pipeline/phases/wildcard-phase.js';
export {
  extractWildcardBindings,
  extractWildcardMemberAccesses,
  indexForWildcards,
  synthesizeWildcardImports,
  type WildcardBinding,
  type WildcardIndex,
  type WildcardMemberAccess,
  type WildcardSynthesisResult,
} from './pipeline/phases/wildcard-synthesis.js';
export { PipelineRunner } from './pipeline/runner.js';
export {
  DEFAULT_OPTIONS,
  type PipelineContext,
  type PipelineOptions,
  type PipelinePhase,
} from './pipeline/types.js';
export {
  getRegistryPath,
  listRepos,
  loadRegistry,
  type RepoRegistry,
  type RepoRegistryEntry,
  registerRepo,
  saveRegistry,
  unregisterRepo,
} from './registry/repo-registry.js';
export {
  buildMarkdownWithQuestions,
  type GraphReportResult,
  generateGraphReport,
  generateGraphReportFromDb,
} from './reporting/graph-report.js';
export {
  importScip,
  ScipDecodeError,
  type ScipImportOptions,
  type ScipImportReport,
} from './scip/index.js';
export {
  type FusedSearchOptions,
  isIdentifierQuery,
  searchGraphFused,
} from './search/fused-search.js';
export {
  AGENT_SCOPE_LABELS,
  type BM25QueryOptions,
  type BM25Result,
  bm25Query,
  CODE_SCOPE_LABELS,
  DOC_SCOPE_LABELS,
  type GraphSearchOptions,
  type GraphSearchResult,
  type HybridQueryOptions,
  type HybridResult,
  hasAgentIntent,
  hasDocIntent,
  hybridQuery,
  type RetrievalMode,
  type SearchScope,
  searchGraph,
  TEST_FACTOR,
  TEST_INTENT,
  TEST_PATH,
} from './search/hybrid-query.js';
export {
  assessRelevance,
  type RelevanceVerdict,
  SEMANTIC_RELEVANT_SIMILARITY,
} from './search/relevance.js';
export { mergeRanks, type RankedResult } from './search/rrf.js';
export { isSensitiveFile } from './security/sensitive-files.js';
export {
  installPlatformSkill,
  installSkillsForPlatform,
  type PlatformSkillConfig,
  type SkillInstallResult,
  type SkillPlatform,
  SUPPORTED_PLATFORMS,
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
  atomicRebuild,
  closeDb,
  type MonographDb,
  type OpenDbOptions,
  openDb,
} from './storage/db.js';
export {
  countEdges,
  deleteEdgesForFile,
  getEdgesForSource,
  getEdgesForSources,
  getEdgesForTarget,
  insertEdge,
  insertEdges,
  resolvedEdgeSql,
  rowToEdge,
} from './storage/edge-store.js';
export {
  extractSearchTerms,
  type FtsResult,
  ftsSearch,
  type HybridSearchResult,
  hybridSearch,
  relevanceFromFtsRank,
} from './storage/fts-store.js';
export { type GodNodeRow, queryGodNodes } from './storage/god-node-query.js';
export {
  countNodes,
  deleteNodesForFile,
  getNode,
  getNodesByIds,
  getNodesForFile,
  getProperty,
  insertNode,
  insertNodes,
  listProperties,
  type PropertyDef,
  queryByProperty,
  rowToNode,
  upsertProperty,
} from './storage/node-store.js';
export { type TestCommands, testCommands } from './test-impact/command.js';
export { COVERAGE_DIR, type CoverageSummary } from './test-impact/coverage-ingest.js';
export {
  type RankedTest,
  rankAffectedTests,
  type TestSelectionInput,
  type TestTier,
  TIER_SCORE,
} from './test-impact/select.js';
export type { Dependent, UneditedDependents } from './test-impact/unedited-dependents.js';
export {
  type AnnotatedFinding,
  CONFIDENCE_SCORE,
  type ComplexityMetrics,
  type CrapScore,
  docId,
  EDGE_RELATIONS,
  type EdgeConfidence,
  type EdgeRelation,
  type EvidenceEntry,
  type FindingAction,
  type FindingActionType,
  fileId,
  folderId,
  type GodNode,
  type MonographCommunity,
  type MonographEdge,
  MonographError,
  type MonographNode,
  makeId,
  NODE_LABELS,
  type NodeLabel,
  type PathNodeKind,
  type PipelineProgress,
  type SuggestedQuestion,
  type SurprisingConnection,
  SYMBOL_ID_VERSION,
  SYMBOL_NODE_LABELS,
  type SymbolIdParts,
  symbolId,
  toNormLabel,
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
  watchAsync,
} from './watch/watcher.js';
export {
  type ApiEdge,
  type ApiNode,
  type ClusterDetail,
  type ClusterSummary,
  type FileContent,
  type FileLine,
  type GrepResult,
  getServerInfo,
  type NodeDetail,
  type ProcessSummary,
  queryCluster,
  queryClusters,
  queryGraphData,
  queryGrep,
  queryNode,
  queryProcess,
  queryProcessesList,
  querySearch,
  queryStats,
  readFileContent,
  rowToApiNode,
  type ServerInfo,
  type StatsData,
  setupApiRoutes,
  streamGraph,
} from './web/api.js';
export {
  createJobRegistry,
  globalJobRegistry,
  type Job,
  type JobRegistry,
  type JobStatus,
  type ProgressEvent,
} from './web/async-jobs.js';
export { getReactUiHtml } from './web/react-ui.js';
export {
  getActiveUrl,
  isServerRunning,
  type ServerHandle,
  type ServerOptions,
  startServer,
} from './web/server.js';
// wiki/wiki-store.js intentionally not re-exported: its WikiPage conflicts with mcp-tools/wiki.ts's WikiPage
export { buildWikiPrompt, type CommunityContext } from './wiki/prompt-builder.js';
export { callLLM, type LLMConfig, type LLMProvider, type LLMResponse } from './wiki/providers.js';
export {
  type GenerateAllResult,
  type GenerateAllWikiPagesOptions,
  type GenerateWikiPageOptions,
  generateAllWikiPages,
  generateWiki,
  generateWikiPage,
  getWikiPage,
  type LlmClient,
  listWikiPages,
  upsertWikiPage,
  type WikiGeneratorOptions,
  type WikiGeneratorResult,
} from './wiki/wiki-generator.js';
