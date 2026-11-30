/**
 * Doctor — whether this project's memory store is the one its knowledge was
 * written to. After a rename, a move or a new HOME the store is a new, empty
 * one and nothing else looks wrong.
 */

import * as path from 'node:path';
import type { HealthCheck } from './doctor-env-checks.js';

const NAME = 'Memory Store Link';

/** Reads only. */
export async function checkMemoryStoreLink(): Promise<HealthCheck> {
  const { getProjectRoot } = await import('../memory/memory-bridge.js');
  const { findRelinkCandidates } = await import('../memory/memory-store-link.js');
  const { inspectStore } = await import('../memory/memory-store-health.js');
  const { readMetadata } = await import('../knowledge/document-metadata-log.js');

  const root = getProjectRoot();
  const { currentDir, candidates } = findRelinkCandidates(root);
  const current = inspectStore(path.join(currentDir, 'lancedb', 'memory.db'));
  if (current.state === 'damaged' || current.state === 'unchecked') {
    const message = `Not checked: ${currentDir} is ${current.state} (see Memory Database)`;
    return { name: NAME, status: 'info', message };
  }
  const empty = !current.entries;

  const indexed = readMetadata(root).filter(
    (m) => m.chunkCount > 0 && m.scope !== 'global' && !m.scope.startsWith('profile:'),
  );
  const missing = indexed.filter((m) => !current.documentHashes?.has(m.contentHash));
  const likely = candidates.filter(
    (c) => c.match === 'alias' || c.match === 'documents' || (c.match === 'name' && empty),
  );

  const messages: string[] = [];
  const fixes: string[] = [];
  if (missing.length) {
    messages.push(
      `${missing.length} of ${indexed.length} indexed document(s) have no text in ${currentDir}, so search cannot find them`,
    );
    const first = path.dirname(missing[0].filePath);
    fixes.push(
      `run \`monomind doc ingest "${first}"\` (or your document paths) to index them again`,
    );
  }
  if (likely.length) {
    const [best] = likely;
    const entries = inspectStore(path.join(best.dir, 'lancedb', 'memory.db')).entries;
    const why = {
      alias: 'another path to this directory',
      documents: 'documents indexed here were recorded under that path',
      name: 'a missing directory of the same name',
      gone: '',
    }[best.match];
    messages.push(
      `${best.dir} (${entries ?? 'unreadable'} entries, last used from ${best.origin}: ${why}) may be this project's memory`,
    );
    // First: re-ingesting restores documents only, a re-link everything.
    fixes.unshift(
      `if it is this project's, run \`monomind memory relink --from "${best.dir}"\` (moves it, deletes nothing)`,
    );
  }
  if (messages.length) {
    return { name: NAME, status: 'warn', message: messages.join('; '), fix: fixes.join('; ') };
  }

  if (empty && candidates.length) {
    return {
      name: NAME,
      status: 'info',
      message: `this project's store is empty and ${candidates.length} store(s) belong to directories that no longer exist (latest: ${candidates[0].origin}). If this project was renamed or moved, \`monomind memory relink\` lists them`,
    };
  }
  return { name: NAME, status: 'pass', message: `No store left behind for ${currentDir}` };
}
