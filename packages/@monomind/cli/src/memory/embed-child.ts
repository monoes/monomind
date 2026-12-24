/**
 * The embedding child process (#897). `org run`/`org serve` must not load ONNX:
 * on some machines it aborts the whole process. They embed here instead, where
 * such a crash costs one vector and not the run.
 *
 * Protocol, one JSON object per line: stdin `{"id", "text"}`; stdout, after the
 * marker, `{"id", "vector"}` (base64 float32) or `{"id", "error"}`. The process
 * ends when its stdin closes.
 */

import { createInterface } from 'node:readline';
import { EMBED_MARKER } from './embed-protocol.js';
import { type Embedder, type EmbedKind, loadLocalEmbedder } from './local-embedder.js';

// stdout carries the protocol only.
console.log = console.info = console.warn = (...args: unknown[]) => console.error(...args);

let embedder: Promise<Embedder> | undefined;

async function answer(line: string): Promise<void> {
  const { id, text, kind } = JSON.parse(line) as {
    id: number;
    text: string;
    kind?: EmbedKind;
  };
  let reply: { id: number; vector?: string; error?: string };
  try {
    // A failed load is kept: the parent restarts the process to try again.
    embedder ??= loadLocalEmbedder({ install: false });
    const fn = await embedder;
    const vector = kind === 'query' ? await fn.embedQuery(text) : await fn.embedDocument(text);
    reply = {
      id,
      vector: Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength).toString('base64'),
    };
  } catch (e) {
    reply = { id, error: e instanceof Error ? e.message : String(e) };
  }
  process.stdout.write(`${EMBED_MARKER}${JSON.stringify(reply)}\n`);
}

let queue: Promise<void> = Promise.resolve();
const lines = createInterface({ input: process.stdin });
lines.on('line', (line) => {
  queue = queue
    .then(() => answer(line))
    .catch((e) => console.error('[embed-child] bad request:', e));
});
lines.on('close', () => {
  // Not process.exit(): with onnxruntime loaded it aborts (ADR-R001), and its
  // threads can hold the event loop open. There is nothing left to flush.
  void queue.finally(() => process.kill(process.pid, 'SIGKILL'));
});
