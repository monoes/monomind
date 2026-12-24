/**
 * Unit tests for query-time document metadata filters (path prefixes, tags)
 * and MCP `knowledge_search` argument validation.
 *
 * Covers:
 *  - whole-segment prefix matching (/a/b vs /a/bc), .., ., trailing slashes
 *  - relative prefixes resolved against projectRoot
 *  - Windows separators, drive letters, UNC paths, platform case rules
 *  - symlink resolution (allowed alias, escaping symlink, symlink loop)
 *  - fail-closed behaviour (empty arrays, missing path/tag, blank/NUL strings)
 *  - MCP arg validation (non-array, non-string items refused cleanly)
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  hasDocumentFilter,
  matchesAnyPathPrefix,
  matchesPathPrefix,
} from '../knowledge/document-filter.js';
import type { DocumentMeta } from '../knowledge/document-pipeline.js';
import { matchesLibraryFilter } from '../knowledge/library.js';
import { refusedSearchArgs } from '../mcp-tools/knowledge-search-args.js';

function meta(over: Partial<DocumentMeta>): DocumentMeta {
  return {
    filePath: '/repo/public/readme.md',
    contentHash: 'h',
    chunkCount: 1,
    indexedAt: '2026-09-21T11:00:00.000Z',
    scope: 'shared',
    size: 100,
    ...over,
  };
}

describe('matchesPathPrefix — POSIX whole-segment & normalization rules', () => {
  const opts = { rootDir: '/repo', platform: 'linux' as const, resolveSymlinks: false };

  it('matches exact path and descendants on whole segments, never partial segment names', () => {
    expect(matchesPathPrefix('/a/b', '/a/b', opts)).toBe(true);
    expect(matchesPathPrefix('/a/b/c.md', '/a/b', opts)).toBe(true);
    expect(matchesPathPrefix('/a/b/sub/d.md', '/a/b', opts)).toBe(true);
    expect(matchesPathPrefix('/a/bc', '/a/b', opts)).toBe(false);
    expect(matchesPathPrefix('/a/bc/d.md', '/a/b', opts)).toBe(false);
    expect(matchesPathPrefix('/a', '/a/b', opts)).toBe(false);
  });

  it('normalizes ., .., repeated slashes and trailing slashes', () => {
    expect(matchesPathPrefix('/a/b/c.md', '/a/b/', opts)).toBe(true);
    expect(matchesPathPrefix('/a/b', '/a/b///', opts)).toBe(true);
    expect(matchesPathPrefix('/a/b/c.md', '/a/x/../b/.', opts)).toBe(true);
    expect(matchesPathPrefix('/a/b/c.md', '/a//b///./', opts)).toBe(true);
    expect(matchesPathPrefix('/a/x/c.md', '/a/x/../b', opts)).toBe(false);
    expect(matchesPathPrefix('/a/b/c.md', '/', opts)).toBe(true);
  });

  it('resolves relative prefixes against rootDir', () => {
    expect(matchesPathPrefix('/repo/docs/guide.md', 'docs', opts)).toBe(true);
    expect(matchesPathPrefix('/repo/docs/guide.md', './docs/', opts)).toBe(true);
    expect(matchesPathPrefix('/repo/docs/guide.md', 'other/../docs', opts)).toBe(true);
    expect(matchesPathPrefix('/repo/docs2/guide.md', 'docs', opts)).toBe(false);
    expect(matchesPathPrefix('/other/file.md', '../other', opts)).toBe(true);
    expect(matchesPathPrefix('/repo/file.md', '.', opts)).toBe(true);
    expect(matchesPathPrefix('/other/file.md', '.', opts)).toBe(false);
  });

  it('enforces exact case on linux', () => {
    expect(matchesPathPrefix('/repo/Docs/guide.md', '/repo/docs', opts)).toBe(false);
    expect(matchesPathPrefix('/repo/docs/guide.md', '/repo/Docs', opts)).toBe(false);
    expect(matchesPathPrefix('/repo/Docs/guide.md', '/repo/Docs', opts)).toBe(true);
  });

  it('fails closed on missing, blank, relative doc paths or NUL bytes', () => {
    expect(matchesPathPrefix('', '/repo', opts)).toBe(false);
    expect(matchesPathPrefix('   ', '/repo', opts)).toBe(false);
    expect(matchesPathPrefix('relative/doc.md', 'relative', opts)).toBe(false);
    expect(matchesPathPrefix('/repo/a.md', '', opts)).toBe(false);
    expect(matchesPathPrefix('/repo/a.md', '   ', opts)).toBe(false);
    expect(matchesPathPrefix('/repo/a.md', '/repo\0/a', opts)).toBe(false);
    expect(matchesPathPrefix('/repo/a\0.md', '/repo', opts)).toBe(false);
    expect(matchesAnyPathPrefix('/repo/a.md', [], opts)).toBe(false);
    expect(matchesAnyPathPrefix(undefined, ['/repo'], opts)).toBe(false);
  });
});

describe('matchesPathPrefix — Windows separators and case', () => {
  const win = { rootDir: 'C:\\Work\\Repo', platform: 'win32' as const, resolveSymlinks: false };

  it('handles backslashes, forward slashes, drive letters, and case-insensitivity', () => {
    expect(matchesPathPrefix('C:\\Work\\Repo\\Docs\\spec.md', 'docs', win)).toBe(true);
    expect(matchesPathPrefix('c:/work/repo/docs/spec.md', 'C:\\Work\\Repo\\Docs\\', win)).toBe(
      true,
    );
    expect(matchesPathPrefix('C:\\Work\\Repo\\Docs2\\spec.md', 'docs', win)).toBe(false);
    expect(matchesPathPrefix('D:\\Work\\Repo\\Docs\\spec.md', 'C:\\Work\\Repo\\Docs', win)).toBe(
      false,
    );
    expect(matchesPathPrefix('C:\\a\\b\\c.md', 'C:\\a\\x\\..\\b\\.', win)).toBe(true);
    expect(matchesPathPrefix('C:\\a\\bc\\d.md', 'C:\\a\\b', win)).toBe(false);
  });

  it('keeps UNC paths distinct from drive paths', () => {
    expect(matchesPathPrefix('\\\\srv\\share\\dir\\a.md', '\\\\SRV\\Share\\dir', win)).toBe(true);
    expect(matchesPathPrefix('\\\\srv\\share\\dir2\\a.md', '\\\\srv\\share\\dir', win)).toBe(false);
    expect(matchesPathPrefix('C:\\srv\\share\\dir\\a.md', '\\\\srv\\share\\dir', win)).toBe(false);
  });

  it('rejects prefixes with win32 segments that normalise to empty (no parent widening)', () => {
    expect(matchesPathPrefix('C:\\Work\\Repo\\forbidden\\secret.md', '...', win)).toBe(false);
    expect(matchesPathPrefix('C:\\Other\\secret.md', 'C:\\:stream', win)).toBe(false);
    expect(
      matchesPathPrefix('C:\\Work\\Repo\\forbidden\\secret.md', 'C:\\Work\\Repo\\.. .', win),
    ).toBe(false);
    expect(
      matchesPathPrefix('C:\\Work\\Repo\\forbidden\\secret.md', 'C:\\Work\\Repo\\   .', win),
    ).toBe(false);
  });
});

describe('matchesPathPrefix — symlink resolution', () => {
  let root = '';
  let realRoot = '';

  beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-filter-sym-'));
    realRoot = fs.realpathSync(root);
    fs.mkdirSync(path.join(root, 'public'), { recursive: true });
    fs.mkdirSync(path.join(root, 'secret'), { recursive: true });
    fs.writeFileSync(path.join(root, 'public', 'ok.md'), 'public doc');
    fs.writeFileSync(path.join(root, 'secret', 'top.md'), 'secret doc');
    // Symlink inside public pointing to secret (escape attempt)
    fs.symlinkSync(path.join(root, 'secret', 'top.md'), path.join(root, 'public', 'escape.md'));
    // Symlink alias pointing to public
    fs.symlinkSync(path.join(root, 'public'), path.join(root, 'pub-alias'));
    // Symlink loop
    fs.symlinkSync(path.join(root, 'loop-b'), path.join(root, 'loop-a'));
    fs.symlinkSync(path.join(root, 'loop-a'), path.join(root, 'loop-b'));
  });

  afterAll(() => {
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  });

  it('matches across macOS /var vs /private/var symlinked roots', () => {
    const docRecordedAsTmp = path.join(root, 'public', 'ok.md');
    expect(matchesPathPrefix(docRecordedAsTmp, 'public', { rootDir: realRoot })).toBe(true);
    expect(matchesPathPrefix(docRecordedAsTmp, path.join(realRoot, 'public'))).toBe(true);
  });

  it('follows an alias prefix to the real allowed directory', () => {
    expect(
      matchesPathPrefix(path.join(realRoot, 'public', 'ok.md'), 'pub-alias', { rootDir: realRoot }),
    ).toBe(true);
  });

  it('blocks a symlink inside an allowed directory that targets a forbidden file', () => {
    const escapeLink = path.join(root, 'public', 'escape.md');
    expect(matchesPathPrefix(escapeLink, 'public', { rootDir: realRoot })).toBe(false);
    expect(matchesPathPrefix(escapeLink, path.join(root, 'public'), { rootDir: root })).toBe(false);
  });

  it('fails closed on symlink loops', () => {
    expect(
      matchesPathPrefix(path.join(root, 'loop-a', 'file.md'), 'loop-a', { rootDir: root }),
    ).toBe(false);
    expect(matchesPathPrefix(path.join(root, 'public', 'ok.md'), 'loop-a', { rootDir: root })).toBe(
      false,
    );
  });
});

describe('matchesLibraryFilter — fail-closed access semantics', () => {
  const opts = { rootDir: '/repo', platform: 'linux' as const, resolveSymlinks: false };

  it('treats empty path or tag arrays as nothing allowed', () => {
    const doc = meta({
      filePath: '/repo/public/a.md',
      provenance: {
        url: 'https://example.com/a',
        title: 'A',
        capturedAt: '2026-09-20T00:00:00.000Z',
        tags: ['public'],
      },
    });
    expect(hasDocumentFilter({ path: [] })).toBe(true);
    expect(hasDocumentFilter({ tag: [] })).toBe(true);
    expect(hasDocumentFilter({})).toBe(false);
    expect(matchesLibraryFilter(doc, { path: [] }, Date.now(), opts)).toBe(false);
    expect(matchesLibraryFilter(doc, { tag: [] }, Date.now(), opts)).toBe(false);
  });

  it('excludes documents with missing path or missing tags when those filters are set', () => {
    const noPath = meta({ filePath: '' });
    const noTags = meta({ filePath: '/repo/public/a.md' });
    expect(matchesLibraryFilter(noPath, { path: ['/repo'] }, Date.now(), opts)).toBe(false);
    expect(matchesLibraryFilter(noTags, { tag: ['public'] }, Date.now(), opts)).toBe(false);
    expect(matchesLibraryFilter(noTags, { tag: [''] }, Date.now(), opts)).toBe(false);
  });

  it('ANDs path and tag filters while ORing within each', () => {
    const doc = meta({
      filePath: '/repo/public/a.md',
      provenance: {
        url: 'https://example.com/a',
        title: 'A',
        capturedAt: '2026-09-20T00:00:00.000Z',
        tags: ['Engineering', 'Docs'],
      },
    });
    expect(
      matchesLibraryFilter(doc, { path: ['other', 'public'], tag: ['docs'] }, Date.now(), opts),
    ).toBe(true);
    expect(
      matchesLibraryFilter(doc, { path: ['public'], tag: ['finance'] }, Date.now(), opts),
    ).toBe(false);
    expect(matchesLibraryFilter(doc, { path: ['secret'], tag: ['docs'] }, Date.now(), opts)).toBe(
      false,
    );
  });
});

describe('refusedSearchArgs — paths & tags type validation', () => {
  it.each([
    { query: 'x', paths: null },
    { query: 'x', paths: '/a/b' },
    { query: 'x', paths: 42 },
    { query: 'x', paths: {} },
    { query: 'x', paths: ['/a', 123] },
    { query: 'x', paths: [null] },
    { query: 'x', tags: null },
    { query: 'x', tags: 'public' },
    { query: 'x', tags: true },
    { query: 'x', tags: ['ok', false] },
    { query: 'x', tags: [{}] },
  ])('refuses invalid input %o with isError and clear message', (input) => {
    const res = refusedSearchArgs(input);
    expect(res).not.toBeNull();
    expect(res?.isError).toBe(true);
    const body = JSON.parse(String(res?.content[0].text));
    expect(body.success).toBe(false);
    expect(String(body.error)).toMatch(/paths|tags/);
  });

  it('accepts omitted, empty, and string-array paths/tags', () => {
    expect(refusedSearchArgs({ query: 'x' })).toBeNull();
    expect(refusedSearchArgs({ query: 'x', paths: [] })).toBeNull();
    expect(refusedSearchArgs({ query: 'x', tags: [] })).toBeNull();
    expect(refusedSearchArgs({ query: 'x', paths: ['/a/b'], tags: ['public'] })).toBeNull();
  });
});
