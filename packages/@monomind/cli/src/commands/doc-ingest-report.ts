/**
 * What `doc ingest` says about a directory beyond the chunk count: what was
 * forgotten and why, and what failed.
 *
 * Split out of doc-ingest.ts.
 */

import type { BatchIngestResult } from '../knowledge/document-types.js';
import { output } from '../output.js';

const SHOWN = 20;

/** The first entries of a list, one per line, and how many more there are. */
export function listSome(entries: string[], shown = SHOWN): void {
  for (const entry of entries.slice(0, shown)) output.writeln(output.dim(`    ${entry}`));
  if (entries.length > shown) {
    output.writeln(output.dim(`    ... and ${entries.length - shown} more`));
  }
}

export function reportSweep(result: BatchIngestResult): void {
  if (result.forgotten) {
    output.writeln(
      output.dim(
        `  Forgot ${result.forgotten.length} document(s) whose file is gone (archived to ${result.forgottenArchive})`,
      ),
    );
  }
  if (result.excluded) {
    output.writeln(
      output.dim(
        `  Forgot ${result.excluded.length} document(s) now excluded by ignore rules (archived to ${result.excludedArchive}); the files stay:`,
      ),
    );
    listSome(result.excluded.map((e) => `${e.filePath} (${e.excludedBy})`));
  }
  if (result.forgetSkipped) output.printWarning(result.forgetSkipped);
  if (result.errors.length) {
    output.writeln(output.dim(`  Errors: ${result.errors.length}`));
    listSome(result.errors, 5);
  }
}
