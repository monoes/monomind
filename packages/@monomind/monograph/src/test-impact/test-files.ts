// ── Which files are tests to run, and which only support them (#889) ─────────

import type Database from 'better-sqlite3';
import { isTestPath } from '../health/hotspot-utils.js';

/** File names that runners recognise as tests by themselves. */
const TEST_NAME =
  /(?:\.(?:test|spec)\.[cm]?[jt]sx?|(?:^|\/)test_[^/]*\.py|_test\.(?:py|go|rb|exs|dart)|_spec\.rb|(?:Test|Tests)\.(?:java|kt|cs|php|swift))$/;

/** Files of a test directory that no runner is pointed at. */
const SUPPORT_PATH =
  /(?:^|\/)(?:__mocks__|__fixtures__|fixtures?|helpers?)\/|(?:^|\/)(?:setup|conftest|helpers?)\.[^/]*$|\.d\.[cm]?ts$/;

const CODE_FILE = /\.(?:[cm]?[jt]sx?|vue|py|go|rs|rb|java|kt|cs|php|swift|dart|exs?|scala)$/;

export const hasTestName = (path: string): boolean => TEST_NAME.test(path);

/** Whether `path` (repository-relative) belongs to the tests. */
export const isTestFile = (path: string): boolean => hasTestName(path) || isTestPath(`/${path}`);

/**
 * Tells a test to run from a helper or fixture: a file without a test's name is
 * support when it sits where support files do, or another test file imports it.
 */
export function testClassifier(db: Database.Database): (path: string) => 'test' | 'support' | null {
  const importers = db.prepare(
    `SELECT DISTINCT s.file_path AS p FROM nodes t
     JOIN edges e ON e.target_id = t.id AND e.relation = 'IMPORTS'
     JOIN nodes s ON s.id = e.source_id
     WHERE t.label = 'File' AND t.file_path = ?`,
  );
  const known = new Map<string, 'test' | 'support' | null>();
  return (path) => {
    let kind = known.get(path);
    if (kind !== undefined) return kind;
    if (!isTestFile(path)) kind = null;
    else if (hasTestName(path)) kind = 'test';
    else if (!CODE_FILE.test(path) || SUPPORT_PATH.test(path)) kind = 'support';
    else {
      const rows = importers.all(path) as { p: string | null }[];
      kind = rows.some((r) => r.p && r.p !== path && isTestFile(r.p)) ? 'support' : 'test';
    }
    known.set(path, kind);
    return kind;
  };
}
