/**
 * Every DOCX failed in a workspace build: an override gave mammoth an
 * `@xmldom/xmldom` major it does not work with, and the error was swallowed,
 * so each file read as having no text. Runs the real extractor on a document
 * written by LibreOffice, nothing mocked.
 */

import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { extractText } from '../capabilities/cap-documents.js';
import { toFileEntry } from '../knowledge/document-ingest.js';
import { ingestDirectory } from '../knowledge/document-pipeline.js';

const DOCX = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'fixtures',
  'documents',
  'libreoffice.docx',
);
const root = fs.mkdtempSync(path.join(tmpdir(), 'mm-docx-'));

afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

describe('DOCX extraction', () => {
  it('reads a real document', async () => {
    const failures: string[] = [];
    const text = await extractText(toFileEntry(DOCX), (reason) => failures.push(reason));
    expect(failures).toEqual([]);
    expect(text).toContain('Onboarding guide');
    expect(text).toContain('Probation lasts six months.');
  });

  it('reports why a damaged one has no text', async () => {
    const broken = path.join(root, 'broken.docx');
    fs.writeFileSync(broken, fs.readFileSync(DOCX).subarray(0, 600));
    const result = await ingestDirectory(root, 'shared', { rootDir: root });
    expect(result.results).toMatchObject([{ filePath: broken, unreadable: true }]);
    expect(result.results[0].error).toMatch(/^could not extract text: \S+/);
  });
});
