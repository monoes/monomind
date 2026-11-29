/**
 * Chunk prefix and boundary variants, swapped in under the product's ingest:
 *
 *   current           the shipped chunker and prefix
 *   title-path        the prefix without the document summary line
 *   shuffled-summary  placebo: the summary line of another document
 *   none              the chunker's output with no enrichment
 *   sections          cut only at headings (long sections as shipped), with the
 *                     title and heading path and no summary line
 */

import type * as Chunking from '../../knowledge/document-chunking.js';

type Chunk = Chunking.TextChunk;
type Actual = typeof Chunking;

export const VARIANTS = ['current', 'title-path', 'shuffled-summary', 'none', 'sections'] as const;
export type Variant = (typeof VARIANTS)[number];

export function variant(): Variant {
  const v = (process.env.MONOMIND_AB_CHUNKS ?? 'current') as Variant;
  if (!VARIANTS.includes(v)) throw new Error(`MONOMIND_AB_CHUNKS: one of ${VARIANTS.join(', ')}`);
  return v;
}

const SIZE = 3200;
const LEAF_PREFIX = /^§ [^\n]+\n/;
/** File path → the summary line the placebo puts there instead of its own. */
const donated = new Map<string, string>();
let product: Actual;

/** The header lines the product puts on a later chunk: title line, then the
 *  summary when the document has one. */
function header(enriched: Chunk, raw: Chunk): string[] {
  const body = raw.text.replace(LEAF_PREFIX, '');
  return enriched.text.slice(0, enriched.text.length - body.length - 1).split('\n');
}

/** Give every document with a summary the summary of one half a corpus away. */
export function donateSummaries(docs: Array<{ path: string; text: string }>): void {
  const probe: Chunk = {
    chunkId: 'p',
    docId: 'p',
    text: 'x',
    startChar: 0,
    endChar: 1,
    chunkIndex: 1,
  };
  const withSummary = docs
    .map((d) => ({
      path: d.path,
      summary: header(product.enrichChunks([probe], d.text, d.path)[0], probe)[1],
    }))
    .filter((d) => d.summary);
  const shift = Math.floor(withSummary.length / 2);
  donated.clear();
  withSummary.forEach((d, i) => {
    donated.set(d.path, withSummary[(i + shift) % withSummary.length].summary);
  });
}

function enrich(chunks: Chunk[], text: string, filePath: string): Chunk[] {
  const v = variant();
  if (v === 'none') return chunks;
  const current = product.enrichChunks(chunks, text, filePath);
  if (v === 'current') return current;
  return current.map((c, i) => {
    if (c === chunks[i]) return c; // the product left it alone
    const [title, summary] = header(c, chunks[i]);
    const donor = donated.get(filePath);
    if (v === 'shuffled-summary' && summary && !donor) throw new Error(`no donor: ${filePath}`);
    const lines = v === 'shuffled-summary' && summary ? [title, donor as string] : [title];
    return { ...c, text: `${lines.join('\n')}\n${chunks[i].text.replace(LEAF_PREFIX, '')}` };
  });
}

/** Offsets of heading lines outside fenced code. */
function headingOffsets(text: string): number[] {
  const out: number[] = [];
  let fenced = false;
  let offset = 0;
  for (const line of text.split('\n')) {
    if (/^\s{0,3}(`{3,}|~{3,})/.test(line)) fenced = !fenced;
    else if (!fenced && /^#{1,6} /.test(line)) out.push(offset);
    offset += line.length + 1;
  }
  return out;
}

/** Whole sections packed up to the chunk size; a longer one is split as shipped. */
async function sectionChunks(docId: string, source: string): Promise<Chunk[]> {
  const text = source.replace(/\r\n/g, '\n');
  const cuts = [...new Set([0, ...headingOffsets(text), text.length])].sort((a, b) => a - b);
  const spans: Array<{ start: number; end: number; text?: string }> = [];
  let open: { start: number; end: number } | undefined;
  for (let i = 0; i + 1 < cuts.length; i++) {
    const [start, end] = [cuts[i], cuts[i + 1]];
    if (open && end - open.start <= SIZE) {
      open.end = end;
      continue;
    }
    if (open) spans.push(open);
    open = undefined;
    if (end - start <= SIZE) open = { start, end };
    else
      for (const part of await product.chunkDocument(docId, text.slice(start, end)))
        spans.push({
          start: start + part.startChar,
          end: start + part.endChar,
          text: part.text,
        });
  }
  if (open) spans.push(open);
  return spans
    .map((s) => ({ ...s, text: s.text ?? text.slice(s.start, s.end) }))
    .filter((s) => s.text.trim())
    .map((s, chunkIndex) => ({
      chunkId: `${docId}:${chunkIndex}`,
      docId,
      text: s.text,
      startChar: s.start,
      endChar: s.end,
      chunkIndex,
    }));
}

/** `vi.mock` factory for `knowledge/document-chunking.js`. */
export function swapChunking(actual: Actual): Actual {
  product = actual;
  return {
    ...actual,
    chunkDocument: (docId, text) =>
      variant() === 'sections' ? sectionChunks(docId, text) : actual.chunkDocument(docId, text),
    enrichChunks: enrich,
  };
}
