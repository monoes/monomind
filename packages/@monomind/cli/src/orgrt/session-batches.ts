// packages/@monomind/cli/src/orgrt/session-batches.ts
import type { CommandLifecycleState } from './agent-runner-types.js';
import { MAX_UNCERTAIN_BATCHES } from './context-limit.js';

interface TrackedBatch {
  uuid: string;
  parts: string[];
  started: boolean;
}

export interface ContextLimitBatchSnapshot {
  uncertainBatches: string[][];
  unsettledPrompts: string[];
  /** From runner events: this list is complete, the mailbox's own leftovers add nothing. */
  exact: boolean;
}

/** Tracks which yielded mailbox batches a session has settled, started, or left
 *  waiting across turn results so context-limit recovery neither drops mail nor
 *  marks unstarted messages. Uses `command_lifecycle` events when the session
 *  emits any, falling back to turn-owed counting otherwise. */
export class SessionBatchTracker {
  private hasLifecycleEvents = false;
  private batches: TrackedBatch[] = [];

  // Fallback counters for runtimes and sessions that emit no command_lifecycle events.
  private turnRunning = false;
  private turnStarter: string[] | undefined;
  private uncertainBatches: string[][] = [];
  private turnsOwed = 0;
  private starterMayWait = false;
  private readonly priorUnsettledBatches: string[][] = [];
  private readonly midTurnBatches: string[][] = [];

  /** Record a batch yielded from the mailbox stream. */
  onYield(uuid: string, parts: string[]): void {
    if (parts.length > 0) {
      this.batches.push({ uuid, parts, started: false });
    }
    if (!this.turnRunning) {
      this.turnRunning = true;
      this.turnStarter = parts;
      this.starterMayWait = this.turnsOwed > 0;
    } else if (parts.length > 0) {
      this.midTurnBatches.push(parts);
    }
  }

  /** Record runner activity from a live turn (assistant, tool_use, tool_result). */
  onTurnActivity(): void {
    this.turnRunning = true;
  }

  /** Record a `command_lifecycle` event from the runner stream. */
  onCommandLifecycle(
    commandUuid: string | undefined,
    state: CommandLifecycleState | undefined,
  ): void {
    this.hasLifecycleEvents = true;
    if (state === 'started' && commandUuid) {
      const found = this.batches.find((b) => b.uuid === commandUuid);
      if (found) found.started = true;
    }
  }

  /** Settle batches answered by a successful turn result. */
  onTurnSuccess(): void {
    this.batches = this.batches.filter((b) => !b.started);

    const waitingStarter = this.starterMayWait && this.turnStarter?.length ? 1 : 0;
    this.uncertainBatches = [
      ...(this.turnsOwed > 0 ? this.uncertainBatches.slice(1) : []),
      ...(waitingStarter ? [this.turnStarter!] : []),
      ...this.midTurnBatches,
    ].slice(-MAX_UNCERTAIN_BATCHES);
    this.turnsOwed = Math.min(
      Math.max(0, this.turnsOwed - 1) + waitingStarter + this.midTurnBatches.splice(0).length,
      MAX_UNCERTAIN_BATCHES,
    );
    this.starterMayWait = false;
    this.priorUnsettledBatches.length = 0;
    this.turnStarter = undefined;
    this.turnRunning = false;
  }

  /** Handle an error, interrupt, or max-turns result without settling anything. */
  onTurnIncomplete(): void {
    if (this.turnStarter?.length) this.priorUnsettledBatches.push(this.turnStarter);
    if (this.midTurnBatches.length) {
      const mid = this.midTurnBatches.splice(0);
      this.turnsOwed += mid.length;
      this.uncertainBatches = [...this.uncertainBatches, ...mid];
    }
    this.starterMayWait = false;
    this.turnStarter = undefined;
    this.turnRunning = false;
  }

  /** Snapshot uncertain (started) and unsettled (unstarted) batches for recovery. */
  failureSnapshot(): ContextLimitBatchSnapshot {
    if (this.hasLifecycleEvents) {
      return {
        uncertainBatches: this.batches.filter((b) => b.started).map((b) => b.parts),
        unsettledPrompts: this.batches.filter((b) => !b.started).flatMap((b) => b.parts),
        exact: true,
      };
    }
    return {
      uncertainBatches: this.uncertainBatches,
      unsettledPrompts: [
        ...this.priorUnsettledBatches,
        ...(this.turnStarter?.length ? [this.turnStarter] : []),
        ...this.midTurnBatches,
      ].flat(),
      exact: false,
    };
  }
}
