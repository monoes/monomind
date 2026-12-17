/**
 * Where an A/B run keeps its files, and what it measures about the machine.
 * Nothing here deletes anything: stores, vectors and results stay under
 * `MONOMIND_AB_DIR` for the next step to read.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { loadavg } from 'node:os';
import { join, resolve } from 'node:path';

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set; see retrieval-ab/vitest.ab.config.ts`);
  return resolve(value);
}

export const abDir = (): string => required('MONOMIND_AB_DIR');
export const modelsDir = (): string => join(abDir(), 'models');

export function subDir(...parts: string[]): string {
  const dir = join(abDir(), ...parts);
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function writeResult(name: string, data: unknown): void {
  writeFileSync(join(subDir('results'), `${name}.json`), `${JSON.stringify(data, null, 1)}\n`);
}

export function readResult<T>(name: string): T | null {
  const file = join(abDir(), 'results', `${name}.json`);
  return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as T) : null;
}

export function resultNames(prefix: string): string[] {
  return readdirSync(subDir('results'))
    .filter((f) => f.startsWith(prefix) && f.endsWith('.json'))
    .map((f) => f.slice(0, -'.json'.length))
    .sort();
}

/** Resident and peak resident memory of this process, in MB. */
export function memoryMb(): { rss: number; peak: number } {
  if (!existsSync('/proc/self/status')) {
    // No procfs (macOS): the peak is not known, so it is reported as the current size.
    const rss = Math.round(process.memoryUsage().rss / 1024 / 1024);
    return { rss, peak: rss };
  }
  const status = readFileSync('/proc/self/status', 'utf8');
  const kb = (key: string) => Number(status.match(new RegExp(`${key}:\\s+(\\d+)`))?.[1] ?? 0);
  return { rss: Math.round(kb('VmRSS') / 1024), peak: Math.round(kb('VmHWM') / 1024) };
}

export const load = (): number[] => loadavg().map((x) => Math.round(x * 10) / 10);

/** Bytes of every file under `dir` (0 when it does not exist). */
export function treeBytes(dir: string): number {
  if (!existsSync(dir)) return 0;
  let total = 0;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    total += e.isDirectory() ? treeBytes(p) : statSync(p).size;
  }
  return total;
}

export function percentile(xs: number[], p: number): number {
  if (!xs.length) return 0;
  const sorted = [...xs].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))];
}

/** Wall and process CPU time (all threads) of `work`, in ms. */
export async function timed<T>(
  work: () => Promise<T>,
): Promise<{ value: T; wallMs: number; cpuMs: number }> {
  const cpu = process.cpuUsage();
  const started = performance.now();
  const value = await work();
  const wallMs = performance.now() - started;
  const used = process.cpuUsage(cpu);
  return { value, wallMs, cpuMs: (used.user + used.system) / 1000 };
}
