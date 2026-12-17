/**
 * Second Brain seeding for `init`: the whole tree when the documents
 * capability is active, the common documentation files otherwise.
 *
 * Split out of executor.ts.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { unembeddedWarning } from '../knowledge/search-method.js';
import { monomindDir } from '../utils/setup-dir.mjs';
import type { InitResult } from './types.js';

/** Non-fatal: a failure is recorded in `result.skipped`. Chunks stored without
 *  vectors (setup installs no model runtime) are reported in `result.warnings`. */
export async function seedSecondBrain(
  targetDir: string,
  hasDocuments: boolean,
  result: InitResult,
): Promise<void> {
  try {
    const knowledgeDir = path.join(monomindDir(targetDir), 'knowledge');
    const hadKnowledge = fs.existsSync(knowledgeDir);
    const { ingestDirectory, ingestDocument } = await import('../knowledge/document-pipeline.js');
    let indexedAnything = false;
    let unembedded = 0;

    if (hasDocuments) {
      console.log('\nIndexing documents for Second Brain...');
      const docResult = await ingestDirectory(targetDir, 'shared', { rootDir: targetDir });
      unembedded += docResult.unembeddedChunks;
      if (docResult.filesProcessed > 0) {
        console.log(
          `  ✓ ${docResult.totalChunks} chunks from ${docResult.filesProcessed} documents`,
        );
        indexedAnything = true;
      } else {
        console.log('  ✓ Knowledge base initialized (no new documents to index)');
      }
    } else {
      // Code-only project: ingest common doc directories and root files so the
      // Second Brain is not empty (zero hits on every prompt otherwise). Skip
      // silently when nothing exists.
      console.log('\nSeeding Second Brain with project docs...');
      let seeded = 0;
      let seededChunks = 0;

      // Ingest doc directories (doc/, docs/) if present
      for (const docDir of ['doc', 'docs']) {
        const dirPath = path.join(targetDir, docDir);
        if (fs.existsSync(dirPath) && fs.statSync(dirPath).isDirectory()) {
          const dirResult = await ingestDirectory(dirPath, 'shared', {
            rootDir: targetDir,
            automatic: true,
          });
          seeded += dirResult.filesProcessed;
          seededChunks += dirResult.totalChunks;
          unembedded += dirResult.unembeddedChunks;
        }
      }

      // Ingest common root markdown files
      for (const rootDoc of ['README.md', 'CONTRIBUTING.md', 'CHANGELOG.md', 'CLAUDE.md']) {
        const filePath = path.join(targetDir, rootDoc);
        if (fs.existsSync(filePath)) {
          const fileResult = await ingestDocument(filePath, 'shared', targetDir, undefined, {
            automatic: true,
          });
          if (!fileResult.skipped) {
            seeded++;
            seededChunks += fileResult.chunksIndexed;
            unembedded += fileResult.unembeddedChunks ?? 0;
          }
        }
      }

      if (seeded > 0) {
        console.log(`  ✓ ${seededChunks} chunks from ${seeded} documents`);
        indexedAnything = true;
      } else {
        console.log('  ✓ Knowledge base initialized (no project docs found)');
      }
    }
    if (unembedded) (result.warnings ??= []).push(`Second Brain: ${unembeddedWarning(unembedded)}`);
    // Idempotency: a re-run over unchanged docs indexes nothing new
    // (ingestDirectory/ingestDocument skip already-ingested content by
    // hash), so only report "created" when the knowledge dir is new.
    if (indexedAnything && !hadKnowledge) result.created.files.push('.monomind/knowledge/');
  } catch (docErr) {
    result.skipped.push(
      `knowledge indexing: ${docErr instanceof Error ? docErr.message : String(docErr)}`,
    );
  }
}
