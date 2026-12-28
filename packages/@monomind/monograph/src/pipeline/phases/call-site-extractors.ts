// ── Call site extraction by language ──────────────────────────────────────────
// Every site comes from the syntax tree, read at parse time into the file's
// record: JavaScript and TypeScript (`CallRecord`, #874), and Python, Go, Java,
// Rust, C#, C and C++ (#916).

import type { ModuleRecord } from '../../parsers/module-record.js';
import type { TypeRef } from '../../parsers/type-record.js';

export interface CallSite {
  callerFileNodeId: string;
  callerFilePath: string;
  calleeRaw: string;
  form: 'method' | 'direct' | 'dynamic';
  receiverName?: string;
  methodName?: string;
  /** What the receiver is, as far as the file says. */
  type?: TypeRef;
  /** A bare call of a parameter or a variable that holds no declared function. */
  local?: boolean;
  /** C#: the class around a call on a capitalized name the file does not declare. */
  owner?: string;
  /**
   * Lines of the function symbol the syntax tree puts the call in, null at module
   * level.
   */
  within?: [number, number] | null;
  /**
   * Source offset of the call, used by scope resolution to find
   * the function enclosing this call. Without it every CALLS edge is
   * attributed to the containing File, which makes a function look "used" by
   * its own file just for being declared there — see the dead-code masking
   * described in graph/dead-code.ts.
   */
  offset?: number;
}

// ── Extension sets ───────────────────────────────────────────────────────────

export const TS_JS_EXTS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx']);
export const CJS_MJS_EXTS = new Set(['.cjs', '.mjs']);
const PY_EXTS = new Set(['.py']);
const GO_EXTS = new Set(['.go']);
const JAVA_EXTS = new Set(['.java']);
const RUST_EXTS = new Set(['.rs']);
const CSHARP_EXTS = new Set(['.cs']);
const C_EXTS = new Set(['.c', '.h']);
const CPP_EXTS = new Set(['.cpp', '.cc', '.cxx', '.hpp', '.hxx']);

export function isSupportedExt(ext: string): boolean {
  return (
    TS_JS_EXTS.has(ext) ||
    CJS_MJS_EXTS.has(ext) ||
    PY_EXTS.has(ext) ||
    GO_EXTS.has(ext) ||
    JAVA_EXTS.has(ext) ||
    RUST_EXTS.has(ext) ||
    CSHARP_EXTS.has(ext) ||
    C_EXTS.has(ext) ||
    CPP_EXTS.has(ext)
  );
}

function recordedCallSites(
  record: ModuleRecord | undefined,
  filePath: string,
  fileNodeId: string,
): CallSite[] {
  return (record?.calls ?? []).map((call) => {
    const written = call.method ? `${call.receiver ?? '?'}.${call.name}` : call.name;
    return {
      offset: call.at,
      callerFileNodeId: fileNodeId,
      callerFilePath: filePath,
      calleeRaw: call.isNew ? `new ${written}` : written,
      form: call.name === '' ? 'dynamic' : call.method ? 'method' : 'direct',
      receiverName: call.receiver,
      methodName: call.name || undefined,
      type: call.type,
      local: call.local,
      owner: call.owner,
      within: call.within ?? null,
    };
  });
}

// ── Main extractor ───────────────────────────────────────────────────────────

/** The call sites of a file of a language with calls, as its record holds them. */
export function extractCallSites(
  filePath: string,
  fileNodeId: string,
  ext: string,
  record?: ModuleRecord,
): CallSite[] {
  return isSupportedExt(ext) ? recordedCallSites(record, filePath, fileNodeId) : [];
}
