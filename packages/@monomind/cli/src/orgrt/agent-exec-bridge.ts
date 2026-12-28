// packages/@monomind/cli/src/orgrt/agent-exec-bridge.ts
import { fstatSync } from 'node:fs';
import type { Readable } from 'node:stream';
import type { AgentMessage } from './agent-runner.js';

// ─── stdio frame bridge (§4.3) ──────────────────────────────────────────────

interface PendingCall {
  settle: (text: string) => void;
  timer: NodeJS.Timeout;
}

/** Whether fd 0 is a pipe or socket, which a caller can write frames to. A TTY,
 *  a file or /dev/null is not, and `--stdin-cancel` never reads it. */
export function stdinIsPipe(): boolean {
  try {
    const stat = fstatSync(0);
    return stat.isFIFO() || stat.isSocket();
  } catch {
    return false;
  }
}

export class StdioToolBridge {
  private pending = new Map<string, PendingCall>();
  private counter = 0;
  private closed = false;
  private buffer = '';
  private stopped = false;
  private release: () => void = () => {};

  constructor(
    private stdin: Readable,
    private toolTimeoutMs: number,
    private emit: (ev: Record<string, unknown>) => void,
    /** Invoked synchronously on a cancel frame — wired to terminate(). */
    private onCancel?: () => void,
    /** `--stdin-cancel` without `--tools stdio`: hear `cancel`, ignore any other input silently. */
    private cancelOnly = false,
  ) {}

  start(): void {
    this.stdin.setEncoding('utf8');
    const startedFlow = !this.stdin.readableFlowing;
    const onData = (chunk: string): void => {
      if (this.stopped) return;
      this.buffer += chunk;
      let nl: number;
      while ((nl = this.buffer.indexOf('\n')) !== -1) {
        const line = this.buffer.slice(0, nl).trim();
        this.buffer = this.buffer.slice(nl + 1);
        if (line) this.handleLine(line);
      }
    };
    const onEnd = (): void => {
      // §4.3: EOF fails every pending call and disables further bridging.
      this.closed = true;
      for (const [id, p] of this.pending) {
        clearTimeout(p.timer);
        p.settle('ERROR: caller closed stdin');
        this.pending.delete(id);
      }
    };
    const onError = (): void => {
      this.closed = true;
    };
    this.stdin.on('data', onData).on('end', onEnd).on('error', onError);
    this.stdin.resume(); // a `data` listener does not restart a paused stream
    this.release = () => {
      this.stdin.off('data', onData).off('end', onEnd).off('error', onError);
      // A paused process.stdin no longer keeps the process alive.
      if (startedFlow) this.stdin.pause();
    };
  }

  private handleLine(line: string): void {
    let frame: any;
    try {
      frame = JSON.parse(line);
    } catch {
      if (this.cancelOnly) return;
      this.emit({
        v: 1,
        type: 'error',
        code: 'bad-frame',
        fatal: false,
        message: `unparseable stdin frame: ${line.slice(0, 120)}`,
      });
      return;
    }
    if (frame?.type === 'cancel') {
      this.cancelRequested = true;
      this.onCancel?.();
      return;
    }
    if (this.cancelOnly) return;
    if (frame?.type === 'tool_result' && typeof frame.id === 'string') {
      const p = this.pending.get(frame.id);
      if (!p) {
        this.emit({
          v: 1,
          type: 'error',
          code: 'bad-frame',
          fatal: false,
          message: `tool_result for unknown or expired id "${frame.id}"`,
        });
        return;
      }
      clearTimeout(p.timer);
      this.pending.delete(frame.id);
      const text =
        frame.result && typeof frame.result === 'object' && typeof frame.result.text === 'string'
          ? frame.result.text
          : typeof frame.result === 'string'
            ? frame.result
            : JSON.stringify(frame.result ?? '');
      p.settle(frame.ok === false ? `ERROR: ${text}` : text);
      return;
    }
    this.emit({
      v: 1,
      type: 'error',
      code: 'bad-frame',
      fatal: false,
      message: `unrecognized stdin frame type: ${String(frame?.type ?? '(none)')}`,
    });
  }

  /** Set when the caller sends a cancel frame; polled by the engine loop. */
  cancelRequested = false;

  /** Invoke a tool on the caller: emit tool_call, await tool_result, echo it. */
  call(name: string, args: Record<string, unknown>): Promise<{ text: string }> {
    if (this.closed) return Promise.resolve({ text: 'ERROR: caller closed stdin' });
    const id = `tc_${++this.counter}`;
    return new Promise((resolve) => {
      const settle = (text: string) => {
        this.pending.delete(id);
        this.emit({
          v: 1,
          type: 'tool_result',
          id,
          ok: !text.startsWith('ERROR:'),
          result: { text },
        });
        resolve({ text });
      };
      const timer = setTimeout(() => settle('ERROR: tool timeout'), this.toolTimeoutMs);
      this.pending.set(id, { timer, settle });
      this.emit({ v: 1, type: 'tool_call', id, name, args });
    });
  }

  /** Stop reading; fail anything still pending. The stream stays usable. */
  stop(): void {
    this.release();
    this.release = () => {};
    this.stopped = true;
    this.closed = true;
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.settle('ERROR: exec terminated');
    }
    this.pending.clear();
  }
}

// ─── usage accounting (cumulative→delta, session.ts parity) ────────────────

export interface UsageCounts {
  in: number;
  out: number;
  cacheRead: number;
  cacheCreation: number;
  usd: number | null;
}

export class UsageTracker {
  private cumulative = new Map<string, UsageCounts>();
  /** Running sum of every delta; `usd` stays null until a cost is reported. */
  readonly total: UsageCounts;
  /** `spentUsd`: what earlier attempts of this turn already cost (#860). */
  constructor(spentUsd: number | null = null) {
    this.total = { in: 0, out: 0, cacheRead: 0, cacheCreation: 0, usd: spentUsd };
  }
  /** `usd` is null when the runner reported no cost (unknown, never $0):
   *  a missing or non-finite `cost_usd` stays null instead of becoming 0. */
  delta(m: AgentMessage): UsageCounts {
    const key = m.session_id ?? '';
    const prev = this.cumulative.get(key) ?? {
      in: 0,
      out: 0,
      cacheRead: 0,
      cacheCreation: 0,
      usd: null,
    };
    // #860: on a resumed session `run_cost_usd` leaves the earlier turns out.
    const cost = m.run_cost_usd === undefined ? m.cost_usd : m.run_cost_usd;
    const usd = typeof cost === 'number' && Number.isFinite(cost) ? cost : null;
    const cur: UsageCounts = {
      in: m.input_tokens ?? 0,
      out: m.output_tokens ?? 0,
      cacheRead: m.cache_read_input_tokens ?? 0,
      cacheCreation: m.cache_creation_input_tokens ?? 0,
      usd,
    };
    // Runners that report per-turn (not cumulative) usage would produce
    // negatives under naive differencing; treat decreasing totals as fresh.
    const d: UsageCounts = {
      in: Math.max(0, cur.in - prev.in),
      out: Math.max(0, cur.out - prev.out),
      cacheRead: Math.max(0, cur.cacheRead - prev.cacheRead),
      cacheCreation: Math.max(0, cur.cacheCreation - prev.cacheCreation),
      usd: usd === null ? null : Math.max(0, usd - (prev.usd ?? 0)),
    };
    // An unknown cost keeps the last known cumulative figure as the base.
    this.cumulative.set(key, { ...cur, usd: usd ?? prev.usd });
    this.total.in += d.in;
    this.total.out += d.out;
    this.total.cacheRead += d.cacheRead;
    this.total.cacheCreation += d.cacheCreation;
    if (d.usd !== null) this.total.usd = (this.total.usd ?? 0) + d.usd;
    return d;
  }
}
