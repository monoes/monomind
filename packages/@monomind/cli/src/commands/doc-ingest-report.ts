/**
 * What `doc ingest` says about a directory beyond the chunk count: the files it
 * skipped and why, what was forgotten, and what failed.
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
  // Every skipped file by name, apart from those already up to date.
  const skipped = result.results.filter((r) => r.skipped && !r.unchanged && r.error);
  const unread = result.results.filter((r) => r.unreadable);
  if (skipped.some((r) => !r.unreadable)) {
    output.writeln(output.dim('  Skipped:'));
    listSome(skipped.filter((r) => !r.unreadable).map((r) => `${r.filePath}: ${r.error}`));
  }
  const directories = result.unreadableDirectories ?? [];
  if (unread.length || directories.length) {
    output.printWarning(`Could not read ${unread.length + directories.length} path(s):`);
    listSome([
      ...unread.map((r) => `${r.filePath}: ${r.error}`),
      ...directories.map((d) => `${d}: directory cannot be read; its documents are marked stale`),
    ]);
  }
  if (result.skippedLinks) {
    output.writeln(
      output.dim(
        `  Left out ${result.skippedLinks.length} link(s): a link is followed only to a document inside it:`,
      ),
    );
    listSome(result.skippedLinks);
  }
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
  // Unreadable files are listed above.
  const errors = result.errors.filter((e) => !unread.some((r) => e.startsWith(`${r.filePath}: `)));
  if (errors.length) {
    output.writeln(output.dim(`  Errors: ${errors.length}`));
    listSome(errors, 5);
  }
}
