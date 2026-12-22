/**
 * Opportunity 8 (2): Stop-hook wakeup mode for interactive sessions.
 * Delivers pending `ask`-priority Mesh messages before a session goes idle,
 * with a per-thread hop limit and a cap on consecutive wakeups, disabled under
 * CI or headless/unattended runs.
 */
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { meshCall, type Reply } from './client.js';
import { sealMessages } from './managed-presence.js';
import type { MeshMessage } from './protocol.js';

type Call = (req: Record<string, unknown>) => Promise<Reply>;

/** Default cap on consecutive Stop-hook wakeups before a user prompt resets it. */
export const DEFAULT_MAX_CONSECUTIVE_WAKES = 3;
/** Default per-thread hop limit (blocks ping-pong loops). */
export const DEFAULT_MAX_THREAD_HOPS = 4;

const OFF_VALUES = new Set(['0', 'false', 'off', 'no']);
const ON_VALUES = new Set(['1', 'true', 'on', 'yes']);

export interface WakeupState {
  consecutiveWakes: number;
  threadWakes: Record<string, number>;
  lastWakeAt?: number;
}

export interface StopWakeupDecision {
  decision: 'block';
  reason: string;
  messages: MeshMessage[];
}

export interface StopWakeupOptions {
  auth: { addr: string; key: string };
  stateFile: string;
  call?: Call;
  env?: NodeJS.ProcessEnv;
  maxConsecutiveWakes?: number;
  maxThreadHops?: number;
  limit?: number;
}

/** True when Stop-hook wakeup must not run (CI, headless, unattended org/SDK, or opt-out). */
export function isStopWakeupDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const opt = String(env.MONOMIND_MESH_STOP_WAKEUP ?? '')
    .trim()
    .toLowerCase();
  if (OFF_VALUES.has(opt)) return true;

  const ci = String(env.CI ?? '')
    .trim()
    .toLowerCase();
  if (ci !== '' && ci !== '0' && ci !== 'false') return true;

  const headless = String(env.MONOMIND_HEADLESS ?? '')
    .trim()
    .toLowerCase();
  if (ON_VALUES.has(headless)) return true;

  if (
    env.MONOMIND_ORG_ROLE ||
    env.MONOMIND_ORG_NAME ||
    env.MONOMIND_SDK_AGENT ||
    env.MONOMIND_AGENT_EXEC ||
    /^sdk/i.test(env.CLAUDE_CODE_ENTRYPOINT ?? '')
  ) {
    return true;
  }
  return false;
}

function parsePositiveInt(val: string | undefined, fallback: number): number {
  if (!val) return fallback;
  const n = Number.parseInt(val, 10);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

export function readWakeupState(stateFile: string): WakeupState {
  try {
    const raw = JSON.parse(readFileSync(stateFile, 'utf8')) as Partial<WakeupState>;
    const consecutiveWakes =
      typeof raw.consecutiveWakes === 'number' && raw.consecutiveWakes >= 0
        ? raw.consecutiveWakes
        : 0;
    const threadWakes =
      raw.threadWakes && typeof raw.threadWakes === 'object' && !Array.isArray(raw.threadWakes)
        ? { ...raw.threadWakes }
        : {};
    return {
      consecutiveWakes,
      threadWakes,
      ...(typeof raw.lastWakeAt === 'number' ? { lastWakeAt: raw.lastWakeAt } : {}),
    };
  } catch {
    return { consecutiveWakes: 0, threadWakes: {} };
  }
}

export function writeWakeupState(stateFile: string, state: WakeupState): void {
  const tmp = `${stateFile}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
  renameSync(tmp, stateFile);
}

/** Reset consecutive wakeup counter on a normal user prompt (keeps per-thread hop counts). */
export function resetConsecutiveWakes(stateFile: string): void {
  try {
    const state = readWakeupState(stateFile);
    if (state.consecutiveWakes === 0) return;
    writeWakeupState(stateFile, { ...state, consecutiveWakes: 0 });
  } catch {
    /* best effort */
  }
}

function threadKeyOf(m: MeshMessage): string {
  return String(m.threadId ?? m.replyTo ?? m.seq);
}

/**
 * Evaluate whether an interactive session should wake on `Stop` for pending
 * `ask`-priority mesh messages. Returns `{ decision: 'block', reason, messages }`
 * when eligible `ask` messages exist, or `null` when idle should proceed.
 */
export async function evaluateStopWakeup(
  opts: StopWakeupOptions,
): Promise<StopWakeupDecision | null> {
  const env = opts.env ?? process.env;
  if (isStopWakeupDisabled(env)) return null;

  const maxWakes =
    opts.maxConsecutiveWakes ??
    parsePositiveInt(env.MONOMIND_MESH_MAX_WAKES, DEFAULT_MAX_CONSECUTIVE_WAKES);
  const maxHops =
    opts.maxThreadHops ?? parsePositiveInt(env.MONOMIND_MESH_MAX_HOPS, DEFAULT_MAX_THREAD_HOPS);

  const state = readWakeupState(opts.stateFile);
  if (state.consecutiveWakes >= maxWakes) return null;

  const call: Call = opts.call ?? ((req) => meshCall(req, { timeoutMs: 800 }));
  let peek: Reply;
  try {
    peek = await call({
      op: 'inbox',
      id: `stop-peek-${Date.now()}`,
      ...opts.auth,
      kind: 'ask',
      limit: opts.limit ?? 10,
      peek: true,
    });
  } catch {
    return null;
  }
  if (!peek.ok || !Array.isArray(peek.messages) || peek.messages.length === 0) return null;

  const asks = (peek.messages as MeshMessage[]).filter((m) => m.kind === 'ask');
  const eligible = asks.filter((m) => {
    const hops = m.hopCount ?? 0;
    if (hops >= maxHops) return false;
    const key = threadKeyOf(m);
    if ((state.threadWakes[key] ?? 0) >= maxHops) return false;
    return true;
  });

  if (eligible.length === 0) return null;

  const nextThreadWakes = { ...state.threadWakes };
  for (const m of eligible) {
    const key = threadKeyOf(m);
    nextThreadWakes[key] = (nextThreadWakes[key] ?? 0) + 1;
  }
  try {
    writeWakeupState(opts.stateFile, {
      consecutiveWakes: state.consecutiveWakes + 1,
      threadWakes: nextThreadWakes,
      lastWakeAt: Date.now(),
    });
  } catch {
    /* best effort — still deliver the messages */
  }

  const lastSeq = eligible.at(-1)?.seq;
  if (lastSeq !== undefined) {
    await call({
      op: 'inbox',
      id: `stop-ack-${Date.now()}`,
      ...opts.auth,
      kind: 'ask',
      limit: eligible.length,
      upTo: lastSeq,
    }).catch(() => {});
  }

  const sealed = sealMessages(eligible, peek.more === true);
  const reason = [
    `[MESH] ${sealed}`,
    'Answer with mesh_send {to: "<from>", kind: "reply", replyTo: <seq>}. (Disable stop wakeup: MONOMIND_MESH_STOP_WAKEUP=0)',
  ].join('\n');

  return { decision: 'block', reason, messages: eligible };
}
