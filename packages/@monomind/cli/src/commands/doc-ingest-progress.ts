/**
 * Progress of a folder ingest, on stderr: one line rewritten in place on a
 * terminal, else a new line about every 30 s.
 */

import * as fs from 'node:fs';

const LINE_EVERY_MS = 30_000;
const REDRAW_EVERY_MS = 250;
/** No estimate before this much indexing has been measured. */
const ESTIMATE_AFTER_MS = 20_000;
const ESTIMATE_AFTER_FILES = 3;

export interface ProgressOptions {
  tty?: boolean;
  write?: (text: string) => void;
  now?: () => number;
}

const duration = (ms: number): string => {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.round(s / 60);
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${m % 60}m`;
};

export function createIngestProgress(options: ProgressOptions = {}) {
  const tty = options.tty ?? process.stderr.isTTY === true;
  const write = options.write ?? ((text: string) => void process.stderr.write(text));
  const now = options.now ?? Date.now;

  let sizes: number[] = [];
  let remaining = 0;
  let done = 0;
  let total = 0;
  let chunks = 0;
  let width = 0;
  let written = now();
  // The file being taken, and what has been indexed since the first one that
  // had something to index. Unchanged files take no time and are left out.
  let current = { size: 0, started: now(), chunks: 0 };
  let indexed = { since: 0, until: 0, bytes: 0, files: 0 };

  const line = (): string => {
    let text = `${done}/${total} files, ${chunks} chunks`;
    const elapsed = now() - indexed.since;
    if (chunks && elapsed > 0) text += `, ${(chunks / (elapsed / 1000)).toFixed(2)} chunks/s`;
    const measured = indexed.until - indexed.since;
    if (indexed.files >= ESTIMATE_AFTER_FILES && measured >= ESTIMATE_AFTER_MS)
      text += `, about ${duration((remaining * measured) / indexed.bytes)} left`;
    return text;
  };

  const report = (): void => {
    if (now() - written < (tty ? REDRAW_EVERY_MS : LINE_EVERY_MS)) return;
    written = now();
    const text = line();
    if (!tty) {
      write(`${text}\n`);
      return;
    }
    write(`\r${text.padEnd(width)}`);
    width = text.length;
  };

  return {
    onFiles(files: string[]): void {
      sizes = files.map((file) => {
        try {
          return fs.statSync(file).size;
        } catch {
          return 0; // the ingest reports it
        }
      });
      total = files.length;
      remaining = sizes.reduce((sum, size) => sum + size, 0);
    },
    /** A file is about to be taken: the ones before it are finished. */
    onProgress(_file: string, filesDone: number, _total?: number): void {
      if (current.chunks) {
        indexed.bytes += current.size;
        indexed.files++;
        indexed.until = now();
      }
      if (filesDone > 0) remaining -= current.size;
      done = filesDone;
      current = { size: sizes[filesDone] ?? 0, started: now(), chunks: 0 };
      report();
    },
    onChunk(): void {
      if (!chunks) indexed = { ...indexed, since: current.started };
      chunks++;
      current.chunks++;
      report();
    },
    /** Clear the line, so that the result starts on an empty one. */
    done(): void {
      if (tty && width) write(`\r${' '.repeat(width)}\r`);
      width = 0;
    },
  };
}
