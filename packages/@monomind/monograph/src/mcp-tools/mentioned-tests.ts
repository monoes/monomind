// ── Text-match fallback for tests that mention a symbol without a traced edge ─

import { basename, extname } from 'node:path';
import type Database from 'better-sqlite3';
import { indexTerms } from '../search/identifier-terms.js';
import { testClassifier } from '../test-impact/test-files.js';

const MAX_MENTIONED_TESTS = 10;
const MIN_NAME_LENGTH = 5;

/** Coarse SQL superset of `isTestFile` so SQLite filters non-test rows early. */
const CANDIDATE_TEST_SQL = `(
  n.file_path LIKE '%.test.%' OR n.file_path LIKE '%.spec.%'
  OR n.file_path LIKE '%/__tests__/%' OR n.file_path LIKE '__tests__/%'
  OR n.file_path LIKE '%/tests/%' OR n.file_path LIKE 'tests/%'
  OR n.file_path LIKE '%/test/%' OR n.file_path LIKE 'test/%'
  OR n.file_path LIKE '%/e2e/%' OR n.file_path LIKE 'e2e/%'
  OR n.file_path LIKE '%\\_test.%' ESCAPE '\\' OR n.file_path LIKE '%\\_spec.%' ESCAPE '\\'
  OR n.file_path LIKE 'test\\_%' ESCAPE '\\' OR n.file_path LIKE '%/test\\_%' ESCAPE '\\'
  OR n.file_path LIKE '%Test.%' OR n.file_path LIKE '%Tests.%'
)`;

function ftsPhraseFor(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length < MIN_NAME_LENGTH) return null;
  const terms = indexTerms(trimmed);
  if (!terms) return null;
  return `"${terms.replace(/"/g, '""')}"`;
}

/**
 * Fallback when static analysis finds no tests: query `node_bodies_fts` for
 * test files mentioning the symbol name(s) first, then the source file base
 * name(s). Skips names under 5 characters and caps results at 10.
 */
export function findMentionedTests(
  db: Database.Database,
  input: { names: string[]; filePaths: string[]; root?: string },
): string[] {
  const symbolPhrases = [
    ...new Set(input.names.map(ftsPhraseFor).filter((p): p is string => p !== null)),
  ];
  const filePhrases = [
    ...new Set(
      input.filePaths
        .map((fp) => basename(fp, extname(fp)))
        .map(ftsPhraseFor)
        .filter((p): p is string => p !== null && !symbolPhrases.includes(p)),
    ),
  ];
  const phrases = [...symbolPhrases, ...filePhrases];
  if (phrases.length === 0) return [];

  const excludeFiles = new Set(input.filePaths);
  const classify = testClassifier(db, input.root);
  const found = new Set<string>();

  let stmt: Database.Statement;
  try {
    stmt = db.prepare(
      `SELECT DISTINCT n.file_path AS filePath
       FROM node_bodies_fts
       JOIN node_bodies b ON b.rowid = node_bodies_fts.rowid
       JOIN nodes n ON n.id = b.node_id
       WHERE node_bodies_fts MATCH ?
         AND n.file_path IS NOT NULL
         AND ${CANDIDATE_TEST_SQL}
       ORDER BY n.file_path`,
    );
  } catch (err) {
    if (/no such table/i.test(String(err))) return [];
    throw err;
  }

  for (const phrase of phrases) {
    if (found.size >= MAX_MENTIONED_TESTS) break;
    try {
      for (const row of stmt.iterate(phrase) as Iterable<{ filePath: string }>) {
        if (found.size >= MAX_MENTIONED_TESTS) break;
        const fp = row.filePath;
        if (excludeFiles.has(fp) || found.has(fp)) continue;
        if (classify(fp) === 'test') found.add(fp);
      }
    } catch (err) {
      if (/no such table|fts5/i.test(String(err))) continue;
      throw err;
    }
  }

  return [...found];
}
