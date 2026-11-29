import { readFileSync } from 'node:fs';
import { basename, extname, relative } from 'node:path';
import { insertEdges } from '../../storage/edge-store.js';
import { insertNodes } from '../../storage/node-store.js';
import type { MonographEdge, MonographNode } from '../../types.js';
import { CONFIDENCE_SCORE, fileId, makeId, toNormLabel } from '../../types.js';
import type { PipelineContext, PipelinePhase } from '../types.js';
import { listDocumentFiles } from './scan.js';

export interface PdfParseOutput {
  sectionNodes: MonographNode[];
  pdfFiles: number;
}

export const pdfParsePhase: PipelinePhase<PdfParseOutput> = {
  name: 'pdf-parse',
  deps: ['structure'],

  async execute(ctx: PipelineContext) {
    if (ctx.options.codeOnly) return { sectionNodes: [], pdfFiles: 0 };

    // Dynamically load @firecrawl/pdf-inspector — skip silently if not installed.
    let extractMarkdown: ((buf: Buffer) => string) | null = null;
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const mod = await (new Function(
        'return import("@firecrawl/pdf-inspector")',
      )() as Promise<any>);
      const processPdf = mod.processPdf;
      extractMarkdown = (buf: Buffer) => {
        const result = processPdf(buf);
        return result.markdown ?? '';
      };
    } catch {
      return { sectionNodes: [], pdfFiles: 0 };
    }

    const pdfPaths = listDocumentFiles(ctx.repoPath, ctx.options.ignore).filter(
      (p) => extname(p).toLowerCase() === '.pdf',
    );
    if (pdfPaths.length === 0) return { sectionNodes: [], pdfFiles: 0 };

    const sectionNodes: MonographNode[] = [];
    const allEdges: MonographEdge[] = [];

    for (const absPath of pdfPaths) {
      const rel = relative(ctx.repoPath, absPath);
      const relFileId = fileId(rel);

      let text: string;
      try {
        const buf = readFileSync(absPath);
        if (buf.length > ctx.options.maxFileSizeBytes * 10) continue;
        text = extractMarkdown(buf);
      } catch {
        continue;
      }

      if (!text || text.trim().length === 0) continue;

      const CHUNK = 1500;
      const OVERLAP = 150;
      const chunks: Array<{ content: string; startChar: number }> = [];
      for (let pos = 0; pos < text.length; pos += CHUNK - OVERLAP) {
        chunks.push({ content: text.slice(pos, pos + CHUNK), startChar: pos });
        if (pos + CHUNK >= text.length) break;
      }

      const docTitle = basename(rel).replace(/\.pdf$/i, '');

      for (let i = 0; i < chunks.length; i++) {
        const { content, startChar } = chunks[i];
        const title = `${docTitle} §${i + 1}`;
        const sectionId = makeId('section', relFileId, String(i));

        const node: MonographNode = {
          id: sectionId,
          label: 'Section',
          name: title,
          normLabel: toNormLabel(title),
          filePath: rel,
          startLine: startChar,
          endLine: startChar + content.length,
          isExported: false,
          properties: { level: 1, content: content.slice(0, 2000), source: 'pdf', chunk: i },
        };
        sectionNodes.push(node);

        allEdges.push({
          id: makeId(relFileId, sectionId, 'defines'),
          sourceId: relFileId,
          targetId: sectionId,
          relation: 'DEFINES',
          confidence: 'EXTRACTED',
          confidenceScore: CONFIDENCE_SCORE.EXTRACTED,
        });
      }
    }

    if (sectionNodes.length > 0) {
      const seenFileIds = new Set<string>();
      const fileNodes: MonographNode[] = [];
      for (const edge of allEdges) {
        if (!seenFileIds.has(edge.sourceId)) {
          seenFileIds.add(edge.sourceId);
          const relPath = sectionNodes.find((n) => n.id === edge.targetId)?.filePath ?? '';
          fileNodes.push({
            id: edge.sourceId,
            label: 'File',
            name: basename(relPath),
            normLabel: toNormLabel(basename(relPath)),
            filePath: relPath,
            isExported: false,
          });
        }
      }
      insertNodes(ctx.db, [...fileNodes, ...sectionNodes]);
      insertEdges(ctx.db, allEdges);
    }

    ctx.onProgress?.({
      phase: 'pdf-parse',
      message: `Parsed ${pdfPaths.length} PDF files → ${sectionNodes.length} chunks`,
    });
    return { sectionNodes, pdfFiles: pdfPaths.length };
  },
};
