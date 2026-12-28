// packages/@monomind/cli/src/orgrt/agent-serve-warm.ts
/**
 * Warm Claude CLI processes for `agent serve` (doc/agent-serve-protocol.md §5).
 *
 * A slot is one ClaudeAgentRunner query kept open in streaming-input mode: each
 * turn pushes one user message and reads until its `result`. Everything fixed
 * when the CLI started is the slot's key, and the slot is bound to the session
 * id it reported: a turn reuses it only with the same key and `--resume` of
 * that session, and only while the session's transcript is as the slot left it
 * (another process may have continued the session). Only an idle slot sits in
 * the pool, so no two turns share one. Anything but a clean turn (error,
 * cancel, a message between turns) kills it.
 */

import { createHash } from 'node:crypto';
import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentExecOptions } from './agent-exec-options.js';
import type { AgentMessage, AgentRunArgs, AgentRunner } from './agent-runner-types.js';
import { claudeConfigDir } from './claude-endpoint.js';

/** Exec options that may differ between two turns of one CLI process. Every
 *  other option is part of the key, including ones added later. */
const PER_TURN = new Set([
  'prompt',
  'attachments',
  'resume',
  'timeoutMs',
  'startupTimeoutMs',
  'toolTimeoutMs',
  'budgetUsd',
  'emit',
  'stdin',
  'stdioFrames',
  'runnerOverride',
  'returnGraceMs',
]);

function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v) ?? 'null';
}

/** A digest, so env values (tokens) are never held or printed as a key. */
export function warmKey(opts: AgentExecOptions, profile: string, conversation: string): string {
  const fixed = Object.fromEntries(Object.entries(opts).filter(([k]) => !PER_TURN.has(k)));
  return createHash('sha256')
    .update(canonical({ ...fixed, profile, conversation }))
    .digest('hex');
}

/** Size and time of the session's transcript; undefined when there is none. */
export function transcriptStamp(
  sessionId: string,
  env: Record<string, string | undefined>,
): string | undefined {
  if (!/^[\w-]+$/.test(sessionId)) return undefined; // it becomes a file name
  try {
    const projects = join(claudeConfigDir(env), 'projects');
    const found: string[] = [];
    for (const p of readdirSync(projects)) {
      try {
        const s = statSync(join(projects, p, `${sessionId}.jsonl`));
        found.push(`${p}:${s.size}:${s.mtimeMs}`);
      } catch {
        /* not in this project */
      }
    }
    return found.sort().join(' ') || undefined;
  } catch {
    return undefined;
  }
}

/** A push-fed async iterable: one consumer, ends or fails once. */
class Channel<T> implements AsyncIterable<T> {
  private items: T[] = [];
  private wake: (() => void) | null = null;
  private done = false;
  private error: unknown;

  get pending(): boolean {
    return this.items.length > 0;
  }

  push(item: T): void {
    this.items.push(item);
    this.wake?.();
  }

  end(error?: unknown): void {
    if (this.done) return;
    this.done = true;
    this.error = error;
    this.wake?.();
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<T> {
    for (;;) {
      while (this.items.length) yield this.items.shift() as T;
      if (this.done) {
        if (this.error) throw this.error;
        return;
      }
      await new Promise<void>((r) => {
        this.wake = r;
      });
      this.wake = null;
    }
  }
}

type Spawned = Parameters<NonNullable<AgentRunArgs['onProcessSpawned']>>[0];
type Cumulative = { usd: number; models: NonNullable<AgentMessage['model_usage']> };

const DENIED = { behavior: 'deny' as const, message: 'no turn is running' };

class Slot {
  private readonly input = new Channel<unknown>();
  private readonly abort = new AbortController();
  private out: Channel<AgentMessage> | null = null;
  private args: AgentRunArgs | null = null;
  private closing = false;
  private graceTimer: NodeJS.Timeout | undefined;
  dead = false;
  sessionId: string | undefined;
  spawned: Spawned | undefined;
  /** Processes that are not this turn's background jobs: what earlier turns
   *  left running, plus what the CLI started for itself (MCP servers). */
  private baseline = new Set<number>();
  private readyBaseline = new Set<number>();
  private lastSeen: number[] = [];
  mcpServers: unknown;
  sawStatus = false;
  turns = 0;
  private control = { start: () => {}, end: () => {} };
  readonly totals: Cumulative = { usd: 0, models: {} };
  private readonly done: Promise<void>;

  constructor(inner: AgentRunner, args: AgentRunArgs, onDead: (s: Slot) => void) {
    this.args = args;
    const stream = inner.run({
      ...args,
      prompt: this.input,
      signal: this.abort.signal,
      // Handlers and the permission gate always reach the running turn's own.
      tools: args.tools.map((t, i) => ({
        ...t,
        handler: (input: Record<string, unknown>) =>
          this.args?.tools[i]
            ? this.args.tools[i].handler(input)
            : Promise.resolve({ text: 'ERROR: no turn is running' }),
      })),
      ...(args.canUseTool
        ? {
            canUseTool: ((...a: Parameters<NonNullable<AgentRunArgs['canUseTool']>>) =>
              this.args?.canUseTool
                ? this.args.canUseTool(...a)
                : Promise.resolve(DENIED)) as NonNullable<AgentRunArgs['canUseTool']>,
          }
        : {}),
      onProcessSpawned: (info) => {
        this.spawned = info;
        this.args?.onProcessSpawned?.(this.turnProcess(info));
      },
      onTurnControl: (control) => {
        this.control = control;
      },
    });
    this.done = (async () => {
      let failure: unknown;
      try {
        for await (const m of stream) {
          if (m.type === 'command_lifecycle') continue;
          if (m.type === 'status' && m.phase === 'ready') {
            this.readyBaseline = new Set(this.spawned?.getBackgroundSurvivors().pids);
            for (const pid of this.readyBaseline) this.baseline.add(pid);
          }
          // Any message without a waiting turn (a background task waking the model) kills the slot.
          if (this.out) this.out.push(m);
          else this.kill();
        }
      } catch (e) {
        failure = e;
      }
      this.dead = true;
      this.out?.end(failure);
      onDead(this);
    })();
  }

  /** The CLI stays alive between turns, so it and what it started for itself
   *  are not reported as `background_pids`. */
  private turnProcess(info: Spawned): Spawned {
    return {
      ...info,
      getBackgroundSurvivors: () => {
        const { pids, supported } = info.getBackgroundSurvivors();
        this.lastSeen = pids; // no second process scan when the next turn starts
        return { supported, pids: pids.filter((p) => p !== info.pid && !this.baseline.has(p)) };
      },
    };
  }

  attach(args: AgentRunArgs): AsyncIterable<AgentMessage> {
    this.args = args;
    this.out = new Channel();
    if (this.turns++ > 0) {
      this.control.start();
      this.baseline = new Set([...this.lastSeen, ...this.readyBaseline]);
      if (this.spawned) args.onProcessSpawned?.(this.turnProcess(this.spawned));
    }
    return this.out;
  }

  detach(): void {
    this.control.end();
    // Something arrived behind the result: the next turn must not be given it.
    if (this.out?.pending) this.kill();
    this.args = null;
    this.out = null;
  }

  send(message: unknown): void {
    this.input.push(message);
  }

  /** No more turns: the CLI exits on end of input, as after a one-shot exec. */
  close(graceMs = 5000): Promise<void> {
    if (!this.closing) {
      this.closing = true;
      this.input.end();
    }
    // `Infinity`: the CLI ends when its own background work does, as after a
    // one-shot exec. A later finite grace (shutdown) still arms the abort.
    if (Number.isFinite(graceMs) && !this.graceTimer) {
      const t = setTimeout(() => this.abort.abort(), graceMs);
      t.unref?.();
      this.graceTimer = t;
      void this.done.finally(() => clearTimeout(t));
    }
    return this.done;
  }

  /** Stop now (cancel, timeout, error): the runner's own kill ladder. */
  kill(): void {
    this.closing = true;
    this.dead = true;
    this.abort.abort();
    this.input.end();
  }
}

/** This turn's share of the running totals a kept process reports. */
function turnShare(m: AgentMessage, slot: Slot): boolean {
  const totals = slot.totals;
  const cost = m.run_cost_usd === undefined ? m.cost_usd : m.run_cost_usd;
  const known = typeof cost === 'number' && Number.isFinite(cost);
  if (known) {
    m.run_cost_usd = Math.max(0, (cost as number) - totals.usd);
    totals.usd = cost as number;
  }
  if (m.model_usage) {
    const share: Cumulative['models'] = {};
    for (const [model, now] of Object.entries(m.model_usage)) {
      const was = totals.models[model];
      const turn = {
        ...now,
        input: now.input - (was?.input ?? 0),
        output: now.output - (was?.output ?? 0),
        cache_read: now.cache_read - (was?.cache_read ?? 0),
        cache_creation: now.cache_creation - (was?.cache_creation ?? 0),
      };
      totals.models[model] = now;
      if (turn.input || turn.output || turn.cache_read || turn.cache_creation) share[model] = turn;
    }
    m.model_usage = Object.keys(share).length ? share : undefined;
  }
  // An unknown cost leaves no base for the next turn's difference.
  return known;
}

/** The turn a warm runner serves. */
export interface WarmTurn {
  key: string;
  resume?: string;
  profile: string;
  conversation: string;
  /** True once a `close` named this conversation: keep nothing. */
  closed?: () => boolean;
}

export interface WarmPoolOptions {
  /** Most idle CLI processes kept. */
  max: number;
  /** An idle process older than this is closed. */
  idleMs: number;
  /** Test seam for `transcriptStamp`. */
  stamp?: typeof transcriptStamp;
}

interface Idle {
  slot: Slot;
  key: string;
  /** The session's transcript when the turn ended. */
  stamp: string;
  profile: string;
  conversation: string;
  timer: NodeJS.Timeout;
}

export class WarmPool {
  private idle = new Map<string, Idle>();
  /** Sessions whose kept process is still exiting. */
  private closing = new Map<string, Promise<void>>();
  private all = new Set<Slot>();

  constructor(private opts: WarmPoolOptions) {}

  get size(): number {
    return this.idle.size;
  }

  /** The runner for one turn of `conversation`, over `inner` (the Claude runner). */
  runner(inner: AgentRunner, turn: WarmTurn): AgentRunner {
    return { run: (args) => this.run(inner, turn, args) };
  }

  /** The idle process of a session; it is the caller's from here on. */
  private take(sessionId: string): Idle | undefined {
    const found = this.idle.get(sessionId);
    if (!found) return undefined;
    clearTimeout(found.timer);
    this.idle.delete(sessionId);
    return found;
  }

  private drop(sessionId: string): void {
    const found = this.take(sessionId);
    if (found) this.retire(sessionId, found.slot);
  }

  /** A CLI writes its cost totals to the transcript as it exits, so the next
   *  turn of the session waits for that (`reuse`). */
  private retire(sessionId: string, slot: Slot): void {
    const exit: Promise<void> = slot.close().finally(() => {
      if (this.closing.get(sessionId) === exit) this.closing.delete(sessionId);
    });
    this.closing.set(sessionId, exit);
  }

  /** The kept process for this turn, if it may still be used. Whatever else
   *  holds the session is closed: it is about to fall behind. */
  private async reuse(
    turn: WarmTurn,
    env: Record<string, string | undefined>,
  ): Promise<Slot | undefined> {
    const id = turn.resume;
    if (!id) return undefined;
    const found = this.take(id);
    if (found) {
      const current =
        found.key === turn.key && !found.slot.dead && found.stamp === this.stamp(id, env);
      if (current) return found.slot;
      this.retire(id, found.slot);
    }
    await this.closing.get(id);
    return undefined;
  }

  private stamp(sessionId: string, env: Record<string, string | undefined>): string | undefined {
    return (this.opts.stamp ?? transcriptStamp)(sessionId, env);
  }

  private keep(slot: Slot, turn: WarmTurn, env: Record<string, string | undefined>): void {
    const id = slot.sessionId;
    // Without a transcript to compare later, another writer would go unseen.
    const stamp = id ? this.stamp(id, env) : undefined;
    if (!id || !stamp) {
      if (id) this.retire(id, slot);
      else void slot.close();
      return;
    }
    this.drop(id);
    const timer = setTimeout(() => this.drop(id), this.opts.idleMs);
    timer.unref?.();
    const { key, profile, conversation } = turn;
    this.idle.set(id, { slot, key, stamp, profile, conversation, timer });
    while (this.idle.size > this.opts.max) this.drop(this.idle.keys().next().value as string);
  }

  /** Close idle processes; no filter closes all of them. */
  close(filter: { profile?: string; conversation?: string } = {}): void {
    for (const [id, e] of this.idle) {
      if (filter.profile !== undefined && e.profile !== filter.profile) continue;
      if (filter.conversation !== undefined && e.conversation !== filter.conversation) continue;
      this.drop(id);
    }
  }

  /** The process is exiting: no time for a graceful close. */
  killAll(): void {
    for (const s of this.all) s.kill();
  }

  /** Server shutdown: every process, idle or not, ends before this resolves. */
  async shutdown(): Promise<void> {
    this.close();
    await Promise.all([...this.all].map((s) => s.close()));
  }

  private async *run(
    inner: AgentRunner,
    turn: WarmTurn,
    args: AgentRunArgs,
  ): AsyncIterable<AgentMessage> {
    const env = { ...process.env, ...args.env };
    // A turn without --resume starts a new conversation: never a kept process.
    let slot = await this.reuse(turn, env);
    const warm = slot !== undefined;
    slot ??= new Slot(inner, args, (s) => this.all.delete(s));
    this.all.add(slot);
    const out = slot.attach(args);
    const onAbort = () => slot.kill();
    args.signal?.addEventListener('abort', onAbort, { once: true });
    let keep = false;
    // Native background work outlives the first result; let those turns end
    // the way a one-shot exec does.
    let background = 0;
    let lingering = false;
    // The turn ended with its own result: its CLI is idle, not mid-work.
    let finished = false;
    try {
      if (args.signal?.aborted) return;
      const first = await (args.prompt as AsyncIterable<unknown>)[Symbol.asyncIterator]().next();
      if (warm && slot.sawStatus) {
        const session_id = slot.sessionId;
        yield { type: 'status', phase: 'initializing' };
        yield {
          type: 'status',
          phase: 'ready',
          mcp_servers: slot.mcpServers,
          session_id,
        } as AgentMessage;
      }
      slot.send(first.value);
      for await (const m of out) {
        if (m.session_id) slot.sessionId = m.session_id;
        if (m.type === 'status') {
          slot.sawStatus = true;
          if (m.phase === 'ready') slot.mcpServers = m.mcp_servers;
          if (warm) continue; // already told above
        }
        if (m.type === 'tool_use' && m.input?.run_in_background === true) lingering = true;
        if (m.type === 'subagent' && m.subagent) {
          if (m.subagent.phase === 'started') background++;
          else if (m.subagent.phase === 'finished') background--;
        }
        if (m.type !== 'result') {
          yield m;
          continue;
        }
        const priced = turnShare(m, slot);
        if (warm) delete m.restored_totals;
        if (lingering || background > 0) {
          // The turn's own timeout and cancel (args.signal) still bound it.
          finished = true;
          void slot.close(Number.POSITIVE_INFINITY);
          yield m;
          continue;
        }
        finished = true;
        keep = priced && !m.is_error && (m.subtype ?? 'success') === 'success';
        yield m;
        break;
      }
    } finally {
      args.signal?.removeEventListener('abort', onAbort);
      slot.detach();
      keep &&= !args.signal?.aborted && !turn.closed?.();
      if (keep && !slot.dead) this.keep(slot, turn, env);
      // A finished turn that is not kept ends its CLI by closing its input:
      // a kill signals the whole tree, including earlier turns' background
      // jobs. Cancel, timeout and error have no such choice.
      else if (!keep) {
        if (!finished || args.signal?.aborted) slot.kill();
        else if (!slot.dead) void slot.close(Number.POSITIVE_INFINITY);
      }
    }
  }
}
