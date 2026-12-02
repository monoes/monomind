/**
 * OKF bundles — export the indexed documents to a portable Open Knowledge
 * Format 0.3 bundle (frontmatter + `index.md`), and ingest one back.
 *
 * A bundle is plain files, so a round trip goes back through the ordinary
 * ingest path rather than restoring index records directly: whatever comes
 * back is re-extracted, re-chunked and re-versioned like any other document.
 * Nothing in a bundle's frontmatter is trusted: it is document text, except
 * that a concept which says it is not current is left out of the index.
 *
 * Split out of document-pipeline.ts.
 *
 * @module v1/cli/knowledge/okf-bundle
 */

import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { extractText } from '../capabilities/cap-documents.js';
// Static import is safe and deliberate: memory-bridge imports only node builtins
// at module scope (everything heavy is lazy), and the project-root rule must not
// be duplicated — two copies of "which directory is this project" is exactly the
// bug this default exists to fix.
import { getProjectRoot } from '../memory/memory-bridge.js';
import { rememberNamed } from './document-exclusion.js';
import { listDocuments, removeDocument } from './document-index.js';
import { ingestDocument, toFileEntry } from './document-ingest.js';
import { contentHash, effectiveRoot } from './document-store.js';
import type { BatchIngestResult, DocumentMeta, IngestResult } from './document-types.js';
import {
  addKeys,
  conceptType,
  declaresVersion,
  type Frontmatter,
  hasKey,
  insideBundle,
  isoTime,
  linkText,
  notCurrentStatus,
  RESERVED_FILES,
  readFrontmatter,
  uriPath,
  writeBundleFile,
  writeBundleIndex,
  yamlString,
} from './okf-format.js';

const EXPORTER = 'process:monomind-doc-export';
const MAX_NAME_CHARS = 80;
/** Larger files are refused by ingest, so their frontmatter is not read. */
const MAX_CONCEPT_BYTES = 50 * 1024 * 1024;

/** A concept file name no other document has, and the spec does not reserve. */
function conceptName(title: string, source: string, taken: Set<string>): string {
  const base =
    title
      .replace(/[^a-zA-Z0-9._-]+/g, '-')
      .toLowerCase()
      // A dot file is not part of a bundle.
      .replace(/^\.+/, '')
      .slice(0, MAX_NAME_CHARS) || 'document';
  const digest = createHash('sha256').update(source).digest('hex').slice(0, 8);
  let name = base;
  for (let n = 1; taken.has(name); n++) name = `${base}-${digest}${n > 1 ? `-${n}` : ''}`;
  taken.add(name);
  return name;
}

/** False for frontmatter that is certainly not YAML: an unquoted value with
 *  `: ` in it, which agent and skill files often have. */
const readableYaml = (fm: Frontmatter): boolean =>
  fm.entries.every((e) => !/^[^"'[{|>#](?:(?! #).)*: /.test(e.inline));

/** One document as a concept. A Markdown file that is already a concept keeps
 *  its frontmatter as written, so that no key is lost; it only gains the
 *  provenance it lacks. */
function conceptFile(doc: DocumentMeta, content: string, source: string): string {
  const file = path.basename(doc.filePath);
  const ext = path.extname(doc.filePath).toLowerCase();
  const url = doc.canonicalUrl;
  const resource =
    url && /^[a-z][a-z0-9+.-]*:/i.test(url)
      ? url.replace(/[\s<>"{}|\\^`]/g, (c) => encodeURIComponent(c))
      : // A scheme of its own: a bare path would resolve inside the bundle.
        `monomind-file:${uriPath(source)}`;
  const sources = [
    'sources:',
    '  - id: source',
    `    resource: ${yamlString(resource)}`,
    `    title: ${yamlString(file)}`,
    `    x-monomind-content-hash: ${yamlString(contentHash(content))}`,
  ];
  const at = isoTime(doc.indexedAt);
  const generated = `generated: { by: ${yamlString(EXPORTER)}${at ? `, at: ${yamlString(at)}` : ''} }`;

  const own = ext === '.md' ? readFrontmatter(content) : null;
  if (own && conceptType(own) && readableYaml(own)) {
    return addKeys(content, own, [
      ...(hasKey(own, 'sources') ? [] : sources),
      // A new `generated` time would change what an existing `verified` means.
      ...(hasKey(own, 'generated') || hasKey(own, 'verified') ? [] : [generated]),
    ]);
  }
  return [
    '---',
    'type: Document',
    `title: ${yamlString(path.basename(file, path.extname(file)))}`,
    `description: ${yamlString(`Extracted from ${file}`)}`,
    `resource: ${yamlString(resource)}`,
    `tags: ["document", ${yamlString(ext.slice(1))}]`,
    ...sources,
    generated,
    `x-monomind-chunk-count: ${doc.chunkCount}`,
    ...(doc.version ? [`x-monomind-version: ${doc.version}`] : []),
    ...(doc.supersedes ? [`x-monomind-supersedes: ${yamlString(doc.supersedes)}`] : []),
    '---',
    '',
  ]
    .join('\n')
    .concat(content);
}

export async function exportToOKF(
  outputDir: string,
  rootDir = getProjectRoot(),
  scope = 'shared',
): Promise<{ exported: number; outputDir: string }> {
  // Sorted, so a document keeps its file name from one export to the next.
  const docs = listDocuments(rootDir, scope).sort((a, b) => (a.filePath < b.filePath ? -1 : 1));
  fs.mkdirSync(outputDir, { recursive: true });

  let exported = 0;
  const indexEntries: string[] = [];
  const taken = new Set([...RESERVED_FILES].map((f) => path.basename(f, '.md')));

  for (const doc of docs) {
    // Read original content
    let content = '';
    try {
      if (fs.existsSync(doc.filePath)) {
        const entry = toFileEntry(doc.filePath);
        content = await extractText(entry);
      }
    } catch {
      continue;
    }

    if (!content) continue;

    const title = path.basename(doc.filePath, path.extname(doc.filePath));
    const source = path.relative(rootDir, doc.filePath).split(path.sep).join('/');
    const name = conceptName(title, source, taken);

    writeBundleFile(outputDir, `${name}.md`, conceptFile(doc, content, source));
    indexEntries.push(
      `* [${linkText(title)}](${name}.md) - ${linkText(path.basename(doc.filePath))} (${doc.chunkCount} chunks)`,
    );
    exported++;
  }

  writeBundleIndex(
    outputDir,
    {
      title: 'Monomind knowledge bundle',
      description: 'Documents exported from a Monomind knowledge base.',
    },
    ['# Documents', '', ...indexEntries, ''].join('\n'),
  );

  return { exported, outputDir };
}

// ── OKF Import ─────────────────────────────────────────────────────

/** The status that leaves a bundle file out, if its frontmatter has one. */
function leftOutStatus(file: string): string | undefined {
  try {
    if (fs.statSync(file).size > MAX_CONCEPT_BYTES) return undefined;
    const fm = readFrontmatter(fs.readFileSync(file, 'utf-8'));
    return fm ? notCurrentStatus(fm) : undefined;
  } catch {
    return undefined; // ingest reports an unreadable file
  }
}

/** Leave a concept out, and take back what an earlier import indexed of it. */
async function leaveOut(
  file: string,
  status: string,
  scope: string,
  rootDir: string,
): Promise<IngestResult> {
  const root = effectiveRoot(scope, rootDir);
  const retired = listDocuments(root, scope).some((d) => d.filePath === file);
  if (retired) await removeDocument(file, scope, root);
  return {
    filePath: file,
    chunksIndexed: 0,
    scope,
    skipped: true,
    notCurrent: status,
    ...(retired ? { retired } : {}),
  };
}

export async function importFromOKF(
  bundleDir: string,
  scope = 'shared',
  rootDir = getProjectRoot(),
): Promise<BatchIngestResult> {
  const resolved = path.resolve(bundleDir);
  // Bundles from before 0.3 declare no version, and their dot files import.
  const declared = declaresVersion(resolved);
  const files = fs
    .readdirSync(resolved, { withFileTypes: true })
    .filter((e) => !e.isDirectory() && e.name.endsWith('.md') && !RESERVED_FILES.has(e.name))
    .filter((e) => !(declared && e.name.startsWith('.')))
    .map((e) => path.join(resolved, e.name));

  // Importing a bundle names it: a later sweep keeps its files.
  rememberNamed(effectiveRoot(scope, rootDir), scope, resolved);

  const result: BatchIngestResult = {
    filesProcessed: 0,
    filesSkipped: 0,
    totalChunks: 0,
    unembeddedChunks: 0,
    errors: [],
    results: [],
  };

  for (const file of files) {
    if (!insideBundle(resolved, file)) {
      result.filesSkipped++;
      result.errors.push(`${file}: not a file inside the bundle`);
      continue;
    }
    const status = leftOutStatus(file);
    const r = status
      ? await leaveOut(file, status, scope, rootDir)
      : await ingestDocument(file, scope, rootDir, undefined, { bundle: true });
    result.results.push(r);
    if (r.skipped) {
      result.filesSkipped++;
    } else {
      result.filesProcessed++;
      result.totalChunks += r.chunksIndexed;
      result.unembeddedChunks += r.unembeddedChunks ?? 0;
    }
    if (r.error && !r.skipped) result.errors.push(`${r.filePath}: ${r.error}`);
  }

  return result;
}
