/**
 * Parent side of the embedding child (#897): an `Embedder` backed by a separate
 * process. A crash, hang or refusal rejects that request only; the bridge then
 * stores without a vector (or searches by keyword) and `memory backfill` fills
 * the gap later. After repeated failures it stops trying for a while.
 */

import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { activeMemoryEmbeddingModel, missingEmbeddingFiles } from '../utils/embedding-models.js';
import { transformersCacheDir } from '../utils/transformers-loader.js';
import { EMBED_MARKER } from './embed-protocol.js';
import type { Embedder, EmbedKind } from './local-embedder.js';

/** The first request includes the model load. */
const FIRST_TIMEOUT_MS = 90_000;
const TIMEOUT_MS = 30_000;
const MAX_CONSECUTIVE_FAILURES = 3;
const RETRY_AFTER_MS = 10 * 60 * 1000;
const MAX_LINE = 1024 * 1024;

interface Pending {
  resolve(vector: Float32Array): void;
  reject(error: Error): void;
  timer: NodeJS.Timeout;
}

let argvOverride: string[] | null = null;
let child: ChildProcess | null = null;
let answered = false;
let failures = 0;
let lastFailure = 0;
let nextId = 0;
const pending = new Map<number, Pending>();

/** Run another program as the child (tests); null restores the real one. */
export function setEmbedChildArgv(argv: string[] | null): void {
  shutdownEmbedChild();
  argvOverride = argv;
  failures = 0;
}

/** Whether a child could embed: the model is on disk. Loads nothing. */
export function embedChildAvailable(): boolean {
  if (argvOverride) return true;
  const cacheDir = transformersCacheDir();
  return !!cacheDir && missingEmbeddingFiles(activeMemoryEmbeddingModel(), cacheDir).length === 0;
}

/** `node embed-child.js`, or through tsx when running from source. */
function childArgv(): string[] {
  if (argvOverride) return argvOverride;
  const compiled = fileURLToPath(new URL('./embed-child.js', import.meta.url));
  if (existsSync(compiled)) return [compiled];
  const tsx = createRequire(import.meta.url).resolve('tsx/cli');
  return [tsx, fileURLToPath(new URL('./embed-child.ts', import.meta.url))];
}

function settle(id: number): Pending | undefined {
  const request = pending.get(id);
  if (request) {
    clearTimeout(request.timer);
    pending.delete(id);
  }
  return request;
}

function fail(id: number, reason: string): void {
  settle(id)?.reject(new Error(`embedding child: ${reason}`));
}

function noteFailure(): void {
  failures++;
  lastFailure = Date.now();
}

function onReply(line: string): void {
  if (!line.startsWith(EMBED_MARKER)) return;
  let reply: { id: number; vector?: string; error?: string };
  try {
    reply = JSON.parse(line.slice(EMBED_MARKER.length));
  } catch {
    return;
  }
  if (!reply.vector) {
    noteFailure();
    fail(reply.id, reply.error ?? 'no vector');
    return;
  }
  failures = 0;
  answered = true;
  const bytes = Buffer.from(reply.vector, 'base64');
  const vector = new Float32Array(bytes.length / 4);
  new Uint8Array(vector.buffer).set(bytes);
  settle(reply.id)?.resolve(vector);
}

/** The running child lost: reject what waits on it. */
function drop(lost: ChildProcess, reason: string): void {
  if (child !== lost) return;
  child = null;
  noteFailure();
  for (const id of [...pending.keys()]) fail(id, reason);
}

function start(): ChildProcess {
  const started = spawn(process.execPath, childArgv(), {
    stdio: ['pipe', 'pipe', 'ignore'],
    windowsHide: true,
  });
  answered = false;
  let buffer = '';
  started.stdout?.setEncoding('utf8');
  started.stdout?.on('data', (data: string) => {
    buffer += data;
    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';
    if (buffer.length > MAX_LINE) buffer = '';
    for (const line of lines) onReply(line);
  });
  // A write to a dead child raises EPIPE here; unhandled it would end the run.
  started.stdin?.on('error', () => drop(started, 'closed its input'));
  started.on('error', (e) => drop(started, e.message));
  started.on('exit', (code, signal) => drop(started, `exited (${signal ?? code})`));
  // An idle child must not keep this process alive; a pending request's timer does.
  started.unref();
  (started.stdin as unknown as { unref?: () => void })?.unref?.();
  (started.stdout as unknown as { unref?: () => void })?.unref?.();
  return started;
}

function requestChildEmbed(text: string, kind: EmbedKind = 'document'): Promise<Float32Array> {
  return new Promise((resolve, reject) => {
    if (failures >= MAX_CONSECUTIVE_FAILURES && Date.now() - lastFailure < RETRY_AFTER_MS) {
      reject(new Error('embedding child: failed repeatedly, not retrying for a while'));
      return;
    }
    try {
      child ??= start();
    } catch (e) {
      noteFailure();
      reject(e instanceof Error ? e : new Error(String(e)));
      return;
    }
    const running = child;
    const id = ++nextId;
    const timer = setTimeout(
      () => {
        drop(running, 'timed out');
        running.kill('SIGKILL');
      },
      answered ? TIMEOUT_MS : FIRST_TIMEOUT_MS,
    );
    pending.set(id, { resolve, reject, timer });
    const payload = kind === 'query' ? { id, text, kind } : { id, text };
    running.stdin?.write(`${JSON.stringify(payload)}\n`);
  });
}

export const childEmbedder: Embedder = Object.assign(
  (text: string, kind: EmbedKind = 'document') => requestChildEmbed(text, kind),
  {
    embedDocument: (text: string) => requestChildEmbed(text, 'document'),
    embedQuery: (text: string) => requestChildEmbed(text, 'query'),
  },
);

/** Stop the child, if one runs. */
export function shutdownEmbedChild(): void {
  const running = child;
  child = null;
  for (const id of [...pending.keys()]) fail(id, 'shut down');
  running?.stdin?.end();
  running?.kill();
}
