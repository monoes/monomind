import { classifyFile } from '../../analysis/file-classifier.js';
import { COMPILER_CONFIDENCE_SCORE } from '../../compiler/resolve.js';
import type { SurprisingConnection } from '../../types.js';
import type { PipelinePhase } from '../types.js';
import type { CommunitiesOutput } from './communities.js';
import type { CrossFileOutput } from './cross-file.js';
import type { ParseOutput } from './parse.js';
import type { TsCompilerPhaseOutput } from './ts-compiler.js';

const WEIGHTS = {
  confidence: 0.3,
  crossType: 0.2,
  crossRepo: 0.15,
  crossCommunity: 0.25,
  peripheral: 0.1,
};

export interface SurprisesOutput {
  surprises: SurprisingConnection[];
}

export const surprisesPhase: PipelinePhase<SurprisesOutput> = {
  name: 'surprises',
  deps: ['cross-file', 'communities', 'parse', 'ts-compiler'],
  async execute(_ctx, deps) {
    const { allEdges, symbolNodes } = deps.get('parse') as ParseOutput;
    const { resolvedEdges } = deps.get('cross-file') as CrossFileOutput;
    const { memberships } = deps.get('communities') as CommunitiesOutput;
    const tsOut = deps.get('ts-compiler') as TsCompilerPhaseOutput | undefined;

    const baseEdges = [...allEdges, ...resolvedEdges];
    const edges =
      tsOut?.ran && (tsOut.addedEdges.length > 0 || tsOut.upgradedEdgeIds.size > 0)
        ? [
            ...baseEdges.map((e) =>
              tsOut.upgradedEdgeIds.has(e.id)
                ? {
                    ...e,
                    confidence: 'EXTRACTED' as const,
                    confidenceScore: COMPILER_CONFIDENCE_SCORE,
                  }
                : e,
            ),
            ...tsOut.addedEdges,
          ]
        : baseEdges;
    const labelIndex = new Map(symbolNodes.map((n) => [n.id, n.label]));
    const inDeg = new Map<string, number>();
    for (const e of edges) inDeg.set(e.targetId, (inDeg.get(e.targetId) ?? 0) + 1);
    const maxDeg = [...inDeg.values()].reduce((a, b) => Math.max(a, b), 1);
    const peripheralThreshold = maxDeg * 0.1;

    const surprises: SurprisingConnection[] = edges
      .filter((e) => e.confidence !== 'EXTRACTED')
      .map((e) => {
        const reasons: string[] = [];
        let score = 0;

        const conf = 1 - e.confidenceScore;
        score += WEIGHTS.confidence * conf;
        if (conf > 0) reasons.push(`${e.confidence} confidence`);

        const srcLabel = labelIndex.get(e.sourceId);
        const tgtLabel = labelIndex.get(e.targetId);
        if (srcLabel && tgtLabel && srcLabel !== tgtLabel) {
          score += WEIGHTS.crossType;
          reasons.push(`cross-type (${srcLabel}→${tgtLabel})`);
        }

        const srcComm = memberships.get(e.sourceId);
        const tgtComm = memberships.get(e.targetId);
        if (srcComm !== undefined && tgtComm !== undefined && srcComm !== tgtComm) {
          score += WEIGHTS.crossCommunity;
          reasons.push('cross-community');
        }

        // Cross-filetype bonus: CODE↔DOCUMENT/PAPER edges get extra weight
        const srcFilePath = symbolNodes.find((n) => n.id === e.sourceId)?.filePath;
        const tgtFilePath = symbolNodes.find((n) => n.id === e.targetId)?.filePath;
        if (srcFilePath && tgtFilePath) {
          const srcFileType = classifyFile(srcFilePath);
          const tgtFileType = classifyFile(tgtFilePath);
          if (
            srcFileType !== tgtFileType &&
            srcFileType !== 'UNKNOWN' &&
            tgtFileType !== 'UNKNOWN'
          ) {
            score += WEIGHTS.crossRepo; // reuse unused crossRepo weight (0.15)
            reasons.push(`cross-filetype (${srcFileType}→${tgtFileType})`);
          }
        }

        if ((inDeg.get(e.targetId) ?? 0) < peripheralThreshold) {
          score += WEIGHTS.peripheral;
          reasons.push('peripheral target');
        }

        return { edge: e, score, reasons };
      })
      .sort((a, b) => b.score - a.score)
      .slice(0, 50);

    return { surprises };
  },
};
