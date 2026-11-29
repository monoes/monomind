// ── Reading per-test coverage reports: lcov and V8 JSON (#889) ───────────────

import { fileURLToPath } from 'node:url';

/** What one report says ran in one source file. */
export interface CoveredFile {
  /** As written in the report: absolute, or relative to some directory. */
  path: string;
  /** lcov `TN`: the test the section came from, when the writer recorded one. */
  testName?: string;
  /** Functions the report knows of; `line` is 0 when only an offset is given. */
  functions: Array<{ name: string; line: number; offset?: number; ran: boolean }>;
  /** Lines that ran (lcov `DA`). */
  lines: number[];
}

export function parseLcov(text: string): CoveredFile[] {
  const files: CoveredFile[] = [];
  let testName: string | undefined;
  let file: CoveredFile | undefined;
  const declared = new Map<string, number>();
  for (const line of text.split(/\r?\n/)) {
    const colon = line.indexOf(':');
    const key = colon < 0 ? line : line.slice(0, colon);
    const value = line.slice(colon + 1);
    if (key === 'TN') testName = value.trim() || undefined;
    else if (key === 'SF') {
      file = { path: value.trim(), testName, functions: [], lines: [] };
      declared.clear();
    } else if (!file) continue;
    else if (key === 'FN') {
      // `FN:<line>[,<end line>],<name>`
      const parts = value.split(',');
      const name = parts.slice(/^\d+$/.test(parts[1] ?? '') ? 2 : 1).join(',');
      declared.set(name, file.functions.length);
      file.functions.push({ name, line: Number(parts[0]), ran: false });
    } else if (key === 'FNDA') {
      const comma = value.indexOf(',');
      const at = declared.get(value.slice(comma + 1));
      if (at !== undefined && Number(value.slice(0, comma)) > 0) file.functions[at]!.ran = true;
    } else if (key === 'DA') {
      const [at, count] = value.split(',');
      if (Number(count) > 0) file.lines.push(Number(at));
    } else if (key === 'end_of_record') {
      files.push(file);
      file = undefined;
    }
  }
  return files;
}

interface V8Script {
  url?: unknown;
  functions?: Array<{
    functionName?: string;
    ranges?: Array<{ startOffset: number; endOffset: number; count: number }>;
  }>;
}

/**
 * A `NODE_V8_COVERAGE` file. Offsets count in the code V8 ran, so for a script
 * with a source map no function is reported: only that its file ran.
 */
export function parseV8(text: string): CoveredFile[] {
  const report = JSON.parse(text) as {
    result?: V8Script[];
    'source-map-cache'?: Record<string, unknown>;
  };
  const mapped = report['source-map-cache'] ?? {};
  const files: CoveredFile[] = [];
  for (const script of Array.isArray(report.result) ? report.result : []) {
    if (typeof script.url !== 'string' || !script.url.startsWith('file://')) continue;
    if (script.url.includes('/node_modules/')) continue;
    const functions = (script.functions ?? []).flatMap((f) => {
      const range = f.ranges?.[0];
      // The unnamed range from offset 0 is the module itself: it runs on import.
      if (!range || (!f.functionName && range.startOffset === 0)) return [];
      return [
        { name: f.functionName ?? '', line: 0, offset: range.startOffset, ran: range.count > 0 },
      ];
    });
    files.push({
      path: fileURLToPath(script.url),
      functions:
        script.url in mapped ? functions.map((f) => ({ ...f, offset: undefined })) : functions,
      lines: [],
    });
  }
  return files;
}
