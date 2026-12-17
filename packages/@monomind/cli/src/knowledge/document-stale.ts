/**
 * Indexed documents whose file could not be read at the last ingest. Their
 * records and text stay, listed in `.monomind/knowledge/unreadable.json`, and
 * search results from them say so (document-sources.ts) until a run reads the
 * file again.
 *
 * A separate file, not the metadata log: the log is the version history, and
 * nothing about a version changes here.
 *
 * @module v1/cli/knowledge/document-stale
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { monomindDir } from '../utils/setup-dir.mjs';
import { withFileLockSync } from './document-lock.js';
import { readMetadata } from './document-metadata-log.js';
import type { IngestResult, UnreadableDocument } from './document-types.js';

export const UNREADABLE_FILE = 'unreadable.json';

/** Put before the text of a result served from a document that is marked. */
export const STALE_NOTICE = '[stale: this file could not be read at the last ingest; older text] ';
/** Added to the tags of such a result. */
export const STALE_TAG = 'stale:unreadable';

const marksFile = (rootDir: string) =>
  path.join(monomindDir(rootDir), 'knowledge', UNREADABLE_FILE);

export function unreadableDocuments(rootDir: string): UnreadableDocument[] {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(marksFile(rootDir), 'utf-8'));
    return Array.isArray(parsed) ? (parsed as UnreadableDocument[]) : [];
  } catch {
    return [];
  }
}

/** Replace the mark of one document: `undefined` takes it away. */
function setMark(rootDir: string, scope: string, filePath: string, reason?: string): void {
  const file = marksFile(rootDir);
  const is = (m: UnreadableDocument) => m.filePath === filePath && m.scope === scope;
  if (reason === undefined && !unreadableDocuments(rootDir).some(is)) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  withFileLockSync(`${file}.lock`, () => {
    const marks = unreadableDocuments(rootDir);
    const since = marks.find(is)?.since ?? new Date().toISOString();
    const next = marks.filter((m) => !is(m));
    if (reason !== undefined) next.push({ filePath, scope, reason, since });
    const temporary = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, `${JSON.stringify(next, null, 2)}\n`, 'utf-8');
    fs.renameSync(temporary, file);
  });
}

export const markUnreadable = (rootDir: string, scope: string, filePath: string, reason: string) =>
  setMark(rootDir, scope, filePath, reason);

export const clearUnreadable = (rootDir: string, scope: string, filePath: string) =>
  setMark(rootDir, scope, filePath);

/** The ingest result for a file whose text cannot be had. What is indexed of it,
 *  if anything, is marked stale. */
export function unreadableResult(
  rootDir: string,
  scope: string,
  filePath: string,
  reason: string,
): IngestResult {
  const stale = readMetadata(rootDir).some((m) => m.filePath === filePath && m.scope === scope);
  if (stale) markUnreadable(rootDir, scope, filePath, reason);
  return {
    filePath,
    chunksIndexed: 0,
    scope,
    skipped: true,
    unreadable: true,
    ...(stale ? { stale: true } : {}),
    error: stale ? `${reason}; the text indexed earlier is kept and marked stale` : reason,
  };
}
