/**
 * What known monomind tests left in real stores and project roots (#909), for
 * `memory cleanup`. Each rule matches the exact shape one test wrote, so real
 * data that merely looks similar is not listed.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

/** tests/security/memory-tools-validation.test.ts rated a made-up entry id
 *  under these task ids, against the real store before #544. */
const FIXTURE_TASK = /^test-clamp-(high|low)-\d+$/;
const FIXTURE_IDS = JSON.stringify(['fake-id']);

/** Namespaces the row rules read. */
export const ARTEFACT_NAMESPACES = ['feedback'] as const;

/** Why this row is a test artefact, or null when it is not one. */
export function testArtefactReason(namespace: string, key: string, content: string): string | null {
  if (namespace !== 'feedback') return null;
  let row: { action?: unknown; entryIds?: unknown; metadata?: { entryIds?: unknown } };
  try {
    row = JSON.parse(content);
  } catch {
    return null;
  }
  const ledgerTask = key.startsWith('applied_') ? key.slice('applied_'.length) : '';
  if (FIXTURE_TASK.test(ledgerTask) && JSON.stringify(row?.entryIds) === FIXTURE_IDS) {
    return 'feedback ledger row of memory-tools-validation.test.ts';
  }
  if (
    FIXTURE_TASK.test(String(row?.action)) &&
    JSON.stringify(row?.metadata?.entryIds) === FIXTURE_IDS
  ) {
    return 'feedback record of memory-tools-validation.test.ts';
  }
  return null;
}

/** `mkdtemp` prefixes of tests that made their stores in the working directory. */
const LEFTOVER_DIR =
  /^\.tmp-(bm25-collision|detect-secrets|embneural|fts-sync|fusion|kg-eval|kg-origin-refs|kg-supersede|kg-surfaces|orgkn|orgmem|proj-root|record-usage|reranker-src|retrieval-quality|search-method|upsert-identity)-[A-Za-z0-9]{6}$/;

/** Directories killed test runs left behind: in the project root, and in the
 *  CLI package when the project is the monomind repository. */
export function leftoverTestDirs(root: string): string[] {
  return [root, path.join(root, 'packages', '@monomind', 'cli')].flatMap((dir) => {
    try {
      return fs
        .readdirSync(dir, { withFileTypes: true })
        .filter((e) => e.isDirectory() && LEFTOVER_DIR.test(e.name))
        .map((e) => path.join(dir, e.name));
    } catch {
      return [];
    }
  });
}
