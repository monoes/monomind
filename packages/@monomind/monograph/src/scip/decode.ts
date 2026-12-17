/**
 * Decoder for the parts of a SCIP index the import reads (#891). Field numbers
 * are those of scip.proto (https://github.com/scip-code/scip, Apache-2.0):
 *
 *   Index        metadata = 1, documents = 2, external_symbols = 3
 *   Metadata     tool_info = 2, project_root = 3
 *   ToolInfo     name = 1, version = 2
 *   Document     occurrences = 2, language = 4, relative_path = 1
 *   Occurrence   range = 1, symbol = 2, symbol_roles = 3, enclosing_range = 7,
 *                single_line_range = 8, multi_line_range = 9
 *
 * Everything else is skipped. Documents are decoded one at a time from the raw
 * bytes, so a large index is never held as one object tree.
 */

import { Reader, ScipDecodeError, text, WIRE } from './wire.js';

/** `SymbolRole` bits of an occurrence. */
export const ROLE = { definition: 0x1, import: 0x2, forwardDefinition: 0x40 } as const;

export interface ScipOccurrence {
  /** 0-based line where the occurrence starts. */
  line: number;
  /** 0-based line where it ends. */
  endLine: number;
  symbol: string;
  /** `SymbolRole` bitset. */
  roles: number;
}

export interface ScipDocument {
  relativePath: string;
  language: string;
  occurrences: ScipOccurrence[];
}

export interface ScipMetadata {
  toolName: string;
  toolVersion: string;
  /** `file://` URI of the directory the document paths are relative to. */
  projectRoot: string;
}

function decodeOccurrence(bytes: Uint8Array): ScipOccurrence {
  const r = new Reader(bytes);
  const range: number[] = [];
  const typed: number[] = [];
  let symbol = '';
  let roles = 0;
  while (!r.done) {
    const f = r.next();
    switch (f.num) {
      case 1:
        Reader.ints(f, range);
        break;
      case 2:
        symbol = text(f);
        break;
      case 3:
        if (f.wire === WIRE.varint) roles = f.value;
        break;
      case 8: // SingleLineRange { line, start_character, end_character }
      case 9: // MultiLineRange { start_line, start_character, end_line, end_character }
        if (f.wire === WIRE.bytes) typed.push(f.num, ...decodeTypedRange(f.bytes, f.num));
        break;
    }
  }
  if (typed.length > 0) {
    const [kind, startLine = 0, endLine = startLine] = typed;
    return { line: startLine, endLine: kind === 8 ? startLine : endLine, symbol, roles };
  }
  // [line, startCharacter, endCharacter] or [startLine, startCharacter, endLine, endCharacter]
  if (range.length !== 3 && range.length !== 4) {
    throw new ScipDecodeError(`an occurrence range of ${range.length} numbers`);
  }
  return { line: range[0]!, endLine: range.length === 3 ? range[0]! : range[2]!, symbol, roles };
}

/** `[startLine, endLine]` of a typed range message. */
function decodeTypedRange(bytes: Uint8Array, num: number): [number, number] {
  const r = new Reader(bytes);
  let start = 0;
  let end: number | undefined;
  while (!r.done) {
    const f = r.next();
    if (f.wire !== WIRE.varint) continue;
    if (f.num === 1) start = f.value;
    else if (f.num === 3 && num === 9) end = f.value;
  }
  return [start, end ?? start];
}

function decodeDocument(bytes: Uint8Array): ScipDocument {
  const r = new Reader(bytes);
  const doc: ScipDocument = { relativePath: '', language: '', occurrences: [] };
  while (!r.done) {
    const f = r.next();
    if (f.num === 1 && f.wire === WIRE.bytes) doc.relativePath = text(f);
    else if (f.num === 2 && f.wire === WIRE.bytes) doc.occurrences.push(decodeOccurrence(f.bytes));
    else if (f.num === 4 && f.wire === WIRE.bytes) doc.language = text(f);
  }
  return doc;
}

/** The index metadata; defaults when the index has none. */
export function decodeMetadata(index: Uint8Array): ScipMetadata {
  const meta: ScipMetadata = { toolName: '', toolVersion: '', projectRoot: '' };
  const r = new Reader(index);
  while (!r.done) {
    const f = r.next();
    if (f.num !== 1 || f.wire !== WIRE.bytes) continue;
    const m = new Reader(f.bytes);
    while (!m.done) {
      const mf = m.next();
      if (mf.num === 3 && mf.wire === WIRE.bytes) meta.projectRoot = text(mf);
      else if (mf.num === 2 && mf.wire === WIRE.bytes) {
        const t = new Reader(mf.bytes);
        while (!t.done) {
          const tf = t.next();
          if (tf.num === 1 && tf.wire === WIRE.bytes) meta.toolName = text(tf);
          else if (tf.num === 2 && tf.wire === WIRE.bytes) meta.toolVersion = text(tf);
        }
      }
    }
    break;
  }
  return meta;
}

/** The documents of the index, one at a time. */
export function* decodeDocuments(index: Uint8Array): Generator<ScipDocument> {
  const r = new Reader(index);
  while (!r.done) {
    const f = r.next();
    if (f.num === 2 && f.wire === WIRE.bytes) yield decodeDocument(f.bytes);
  }
}

export { ScipDecodeError } from './wire.js';
