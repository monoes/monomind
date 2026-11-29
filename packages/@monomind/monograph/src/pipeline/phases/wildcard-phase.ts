import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { MonographEdge, MonographNode } from '../../types.js';
import type { PipelineContext, PipelinePhase } from '../types.js';
import type { CrossFileOutput } from './cross-file.js';
import type { ParseOutput } from './parse.js';
import { indexForWildcards, synthesizeWildcardImports } from './wildcard-synthesis.js';

export interface WildcardSynthesisOutput {
  synthesizedCount: number;
}

export const wildcardSynthesisPhase: PipelinePhase<WildcardSynthesisOutput> = {
  name: 'wildcard-synthesis',
  deps: ['parse', 'cross-file'],
  async execute(
    ctx: PipelineContext,
    deps: Map<string, unknown>,
  ): Promise<WildcardSynthesisOutput> {
    const { symbolNodes: allNodes, allEdges, fileContents } = deps.get('parse') as ParseOutput;
    const { resolvedEdges } = deps.get('cross-file') as CrossFileOutput;

    const allKnownEdges: MonographEdge[] = [...allEdges, ...resolvedEdges];
    const allKnownNodes: MonographNode[] = allNodes;

    let synthesizedCount = 0;

    const fileNodeIndex = new Map<string, string>();
    for (const node of allKnownNodes) {
      if (node.filePath) fileNodeIndex.set(node.filePath, node.id);
    }

    const stmt = ctx.db.prepare(`
      INSERT OR IGNORE INTO edges (id, source_id, target_id, relation, confidence, confidence_score)
      VALUES (?, ?, ?, ?, ?, ?)
    `);

    // Built once: indexing the whole graph again for every file took seconds (#881).
    const index = indexForWildcards(allKnownNodes, allKnownEdges);

    // Only files with a real node: there's no valid row to attach a source_id
    // to otherwise, and fabricating one violates the edges table's FOREIGN KEY
    // constraint on source_id (issue #40).
    for (const [filePath, fileNodeId] of fileNodeIndex) {
      // `fileContents` holds re-parsed files only; cached ones are read here.
      let source = fileContents.get(filePath);
      if (source === undefined) {
        try {
          source = readFileSync(join(ctx.repoPath, filePath), 'utf-8');
        } catch {
          continue;
        }
      }
      const { synthesizedEdges } = synthesizeWildcardImports(
        fileNodeId,
        source,
        allKnownNodes,
        allKnownEdges,
        index,
      );

      for (const edge of synthesizedEdges) {
        stmt.run(
          edge.id,
          edge.sourceId,
          edge.targetId,
          edge.relation,
          edge.confidence,
          edge.confidenceScore,
        );
        synthesizedCount++;
      }
    }

    return { synthesizedCount };
  },
};
