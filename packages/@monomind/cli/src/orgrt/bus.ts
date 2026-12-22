// packages/@monomind/cli/src/orgrt/bus.ts

import { existsSync, readFileSync } from 'node:fs';
import { appendFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { attachOtelBusSubscriber, type OtelBusHandle } from './otel-bus.js';
import type { BusEvent } from './types.js';

type Listener = (e: BusEvent) => void;

/**
 * Ground-truth event log for one org run. Append-only JSONL + in-process fanout.
 * Every message, tool decision, asset, and usage record flows through here.
 */
export class OrgBus {
  private listeners = new Set<Listener>();
  private seq = 0;
  private pending: Promise<void> = Promise.resolve();
  private dirReady = false;
  private sealed = false;
  readonly file: string;
  readonly otel?: OtelBusHandle;

  constructor(
    readonly org: string,
    readonly run: string,
    readonly dir: string,
  ) {
    this.file = join(dir, 'bus.jsonl');
    if (process.env.MONOMIND_OTLP_ENDPOINT) {
      this.otel = attachOtelBusSubscriber(this) ?? undefined;
    }
  }

  subscribe(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  emit(partial: Omit<BusEvent, 'id' | 'ts' | 'org' | 'run'>): BusEvent {
    const e: BusEvent = {
      id: `${this.run}-${Date.now()}-${this.seq++}`,
      ts: Date.now(),
      org: this.org,
      run: this.run,
      ...partial,
    };
    // serialize writes; never block emitters
    if (this.sealed) {
      // Post-seal: still fan out to listeners below (nothing silently lost
      // from anyone still watching), but never schedule a new disk write —
      // a late emit from a subscriber the caller couldn't wait for (see
      // seal()'s doc comment) must not be able to recreate bus.jsonl inside
      // a run directory that's already being torn down.
      for (const fn of this.listeners) {
        try {
          fn(e);
        } catch {
          /* listener errors never break the bus */
        }
      }
      return e;
    }
    this.pending = this.pending
      .then(async () => {
        if (!this.dirReady) {
          await mkdir(this.dir, { recursive: true });
          this.dirReady = true;
        }
        await appendFile(this.file, `${JSON.stringify(e)}\n`, 'utf8');
      })
      .catch((err) => {
        // R7: surface durable-log failures instead of swallowing under DEBUG.
        // Without this, summarizeRun() reads back a partial bus.jsonl and
        // produces wrong run summaries while the dashboard looks healthy
        // (in-memory listeners still got the event). Emit a follow-up audit
        // event so the loss is visible in the next-history read.
        if (process.env.DEBUG || process.env.MONOMIND_DEBUG)
          console.error('[org-bus] event write failed:', err);
        try {
          const audit: BusEvent = {
            id: `${this.run}-${Date.now()}-${this.seq++}-audit`,
            ts: Date.now(),
            org: this.org,
            run: this.run,
            type: 'audit',
            from: 'system',
            msg: `bus append failed: ${err instanceof Error ? err.message : String(err)}. Event id ${e.id} not persisted.`,
          };
          // best-effort second write — if the FS is genuinely down this also
          // fails silently, but on transient SQLITE_BUSY-style hiccups the
          // audit line lands and the lost event is at least attributable.
          void appendFile(this.file, `${JSON.stringify(audit)}\n`, 'utf8').catch(() => {});
        } catch {
          /* nothing more we can do */
        }
      });
    for (const fn of this.listeners) {
      try {
        fn(e);
      } catch {
        /* listener errors never break the bus */
      }
    }
    return e;
  }

  /** Await all queued disk writes (tests, shutdown). Listeners registered via subscribe() run
   *  synchronously inside emit() — flush() has no visibility into any async work they schedule
   *  off of that (e.g. the forwarder's HTTP POSTs). A caller that needs an async subscriber's
   *  work to have settled too must await that subscriber's own completion signal separately
   *  (see daemon.ts stopOrg(), which awaits forwarder.settle() alongside bus.flush()). */
  flush(): Promise<void> {
    return this.pending;
  }

  /** Await the final queued disk write, then permanently stop scheduling new
   *  ones — emit() keeps fanning out to in-memory listeners after this, it
   *  just never touches disk again. For a caller that's about to delete the
   *  run directory (a test's afterEach, or a real stop/cleanup path): a late
   *  emit() from work that outlived flush()'s snapshot (per flush()'s own
   *  doc comment) would otherwise recreate bus.jsonl mid-delete. Idempotent. */
  async seal(): Promise<void> {
    await this.pending;
    this.sealed = true;
    if (this.otel) {
      await this.otel.settle();
      this.otel.unsubscribe();
    }
  }

  static readHistory(dir: string): BusEvent[] {
    const f = join(dir, 'bus.jsonl');
    if (!existsSync(f)) return [];
    return readFileSync(f, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((l) => {
        try {
          return JSON.parse(l) as BusEvent;
        } catch {
          return null;
        }
      })
      .filter((e): e is BusEvent => e !== null);
  }
}
