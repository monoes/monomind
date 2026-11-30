// ── Which files are tests to run, and which only support them (#889) ─────────

import { basename, dirname } from 'node:path';
import type Database from 'better-sqlite3';
import { isTestPath } from '../health/hotspot-utils.js';
import { includeCheck } from './includes.js';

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

const JAVASCRIPT = /\.[cm]?[jt]sx?$/;

/** The repository an index at `<root>/.monomind/monograph.db` is of. */
function rootOf(db: Database.Database): string | undefined {
  const directory = dirname(db.name);
  return basename(directory) === '.monomind' ? dirname(directory) : undefined;
}

/**
 * Tells a test to run from a helper or fixture: a file without a test's name is
 * support when the configured runner does not include it, it sits where support
 * files do, or another test file imports it. `root` is where the runner
 * configurations are read (default: the repository of the index).
 */
export function testClassifier(
  db: Database.Database,
  root = rootOf(db),
): (path: string) => 'test' | 'support' | null {
  const included = root ? includeCheck(root) : () => null;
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
    const excluded = () => JAVASCRIPT.test(path) && included(path) === false;
    if (!isTestFile(path)) kind = null;
    // A named test the runner leaves out may be run another way, a fixture not.
    else if (hasTestName(path)) kind = SUPPORT_PATH.test(path) && excluded() ? 'support' : 'test';
    else if (!CODE_FILE.test(path) || SUPPORT_PATH.test(path) || excluded()) kind = 'support';
    else {
      const rows = importers.all(path) as { p: string | null }[];
      kind = rows.some((r) => r.p && r.p !== path && isTestFile(r.p)) ? 'support' : 'test';
    }
    known.set(path, kind);
    return kind;
  };
}
