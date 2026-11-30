/**
 * The record of the last failed refresh of an index: `rebuild-status.json`,
 * the file the session hooks already write (`.claude/helpers/utils/monograph-resolve.cjs`),
 * next to the database so every reader of that index sees it.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const MAX_MESSAGE = 300;

const statusPath = (dbPath: string): string =>
  join(dirname(dbPath), 'graph', 'rebuild-status.json');

interface RefreshStatus {
  ok?: boolean;
  message?: string;
  at?: number;
}

function readStatus(dbPath: string): RefreshStatus | null {
  try {
    return JSON.parse(readFileSync(statusPath(dbPath), 'utf8')) as RefreshStatus;
  } catch {
    return null;
  }
}

/** First line of the error, plus its cause's when there is one. */
function describe(error: unknown): string {
  const firstLine = (e: unknown) =>
    String(e instanceof Error ? e.message : e)
      .split('\n')[0]
      .trim();
  const cause = error instanceof Error ? error.cause : undefined;
  const message = cause ? `${firstLine(error)}: ${firstLine(cause)}` : firstLine(error);
  return message.slice(0, MAX_MESSAGE);
}

/** Never throws: recording a failure must not replace the failure being reported. */
export function recordRefreshFailure(dbPath: string, error: unknown): void {
  // `<root>/.monomind/monograph.db`: a failure about a missing root must not create it.
  if (!existsSync(dirname(dirname(dbPath)))) return;
  try {
    const message = describe(error);
    const previous = readStatus(dbPath);
    // The hooks add their own fields (fix, repeat count) to the same failure: keep them.
    const same = previous?.ok === false && previous.message?.includes(message);
    const status = same
      ? { ...previous, at: Date.now() }
      : { ok: false, reason: 'build', message, at: Date.now() };
    mkdirSync(dirname(statusPath(dbPath)), { recursive: true });
    writeFileSync(statusPath(dbPath), JSON.stringify(status));
  } catch {
    /* the record is best effort */
  }
}

/** The failure of a refresh newer than the build recorded as `indexedAt`, if any. */
export function readRefreshFailure(dbPath: string, indexedAt: string | undefined): string | null {
  const status = readStatus(dbPath);
  if (status?.ok !== false || typeof status.message !== 'string') return null;
  const built = Date.parse(indexedAt ?? '');
  return typeof status.at === 'number' && status.at <= built ? null : status.message;
}
