/**
 * How many threads the local ONNX models may use. Left alone, ONNX Runtime
 * starts one per core and its idle threads spin, so on a busy machine
 * embedding costs many times the CPU for no gain in speed.
 */

import { availableParallelism } from 'node:os';

const DEFAULT_MAX_THREADS = 4;

/** Options to spread into a transformers.js model or pipeline load.
 *  `MONOMIND_ONNX_THREADS` sets the number; 0 leaves it to ONNX Runtime. */
export function onnxThreadOptions(env: NodeJS.ProcessEnv = process.env): {
  session_options?: { intraOpNumThreads: number };
} {
  const raw = env.MONOMIND_ONNX_THREADS?.trim() ?? '';
  const asked = /^\d+$/.test(raw) ? Number(raw) : undefined;
  if (asked === 0) return {};
  const threads = asked ?? Math.min(DEFAULT_MAX_THREADS, availableParallelism());
  return { session_options: { intraOpNumThreads: threads } };
}
