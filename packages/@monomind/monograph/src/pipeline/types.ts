import type Graph from 'graphology';
import type { MonographDb } from '../storage/db.js';
import type { PipelineProgress } from '../types.js';

export interface PipelineContext {
  repoPath: string;
  db: MonographDb;
  graph: Graph;
  onProgress: (p: PipelineProgress) => void;
  options: PipelineOptions;
}

export interface PipelineOptions {
  codeOnly: boolean;
  maxFileSizeBytes: number;
  workerPoolThreshold: number;
  workerChunkBudgetBytes: number;
  ignore: string[];
  /** Max Section nodes to submit to LLM extraction (0 = disabled). Default 0. */
  llmMaxSections: number;
  /** When true, bypass the on-disk extraction cache entirely and re-parse every file from scratch. Default false. */
  force?: boolean;
  /**
   * Index the tool-managed asset dirs `monomind init` writes (`.pi/`, and the Agent/Skill
   * definitions under `.claude/`). Off by default: in a fresh project they are ~9% of the
   * nodes and none of it is the user's code.
   */
  includeToolAssets?: boolean;
  /**
   * Run the optional TypeScript compiler pass after tree-sitter to confirm and
   * enrich TS/JS CALLS/REFERENCES edges without deleting heuristic edges (#891).
   * Off by default; persisted per project once enabled (pass `false` to disable).
   * On this repo, measured peak process-tree memory is ~2.48 GB vs ~1.05 GB off
   * (including the native TypeScript child process; wall time ~43s vs ~24s).
   */
  compilerResolution?: boolean;
}

export const DEFAULT_OPTIONS: PipelineOptions = {
  codeOnly: false,
  maxFileSizeBytes: 524288,
  workerPoolThreshold: 15,
  workerChunkBudgetBytes: 20971520,
  ignore: [],
  llmMaxSections: 0,
  force: false,
  includeToolAssets: false,
  compilerResolution: false,
};

export interface PipelinePhase<TOutput> {
  name: string;
  deps: string[];
  execute(ctx: PipelineContext, depOutputs: Map<string, unknown>): Promise<TOutput>;
}
