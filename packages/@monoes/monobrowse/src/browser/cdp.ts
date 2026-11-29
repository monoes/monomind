import { DEFAULT_CDP_PORT } from './cdp-port.js';
import type { CdpTransport } from './transport.js';
import { WebSocketTransport } from './transport.js';
import type { CdpCommand, CdpResponse, CdpTarget } from './types.js';

// send() had no timeout of its own — a command whose response never arrives
// (wedged/crashed renderer, dropped socket that never fires 'close') left a
// pendingCommands entry forever, hanging whatever awaited it (and, since
// most CLI actions await a single send(), the whole CLI process). Ad-hoc
// timeouts were previously patched in at a handful of call sites (e.g.
// actions.ts's evaluateJs) instead of here, so most commands had no
// protection at all. This is the default for every send() unless a caller
// passes 0 (no timeout) or a different value.
export const DEFAULT_CDP_SEND_TIMEOUT_MS = 30_000;

// The message every path uses to say the connection went away. Shared so a
// caller matching on it does not have to care which transport was under it.
const CDP_CLOSED_MESSAGE = 'CDP connection closed';

export class CdpClient {
  private transport: CdpTransport | null = null;
  private pendingCommands = new Map<
    number,
    {
      resolve: (r: CdpResponse) => void;
      reject: (e: Error) => void;
      timer?: ReturnType<typeof setTimeout>;
    }
  >();
  private eventListeners = new Map<
    string,
    Set<(params: Record<string, unknown>, sessionId?: string) => void>
  >();
  private nextId = 1;
  private connected = false;

  constructor() {
    // Target.targetCrashed/targetDestroyed fire over the same WS connection
    // as command responses, but a crashed renderer's connection can otherwise
    // sit open with no 'close'/'error' event ever firing — flush pending
    // commands here so send() doesn't have to wait out its own timeout.
    this.on('Target.targetCrashed', () => this.flushPending(new Error('CDP target crashed')));
    this.on('Target.targetDestroyed', () => this.flushPending(new Error('CDP target destroyed')));
  }

  private flushPending(err: Error): void {
    this.connected = false;
    for (const { reject: r, timer } of this.pendingCommands.values()) {
      if (timer) clearTimeout(timer);
      r(err);
    }
    this.pendingCommands.clear();
  }

  /** Connect to a Chrome DevTools WebSocket endpoint (the original path). */
  async connect(wsUrl: string): Promise<void> {
    return this.connectTransport(new WebSocketTransport(wsUrl));
  }

  /**
   * Connect over any transport — a local DevTools socket, or the extension
   * bridge to the user's own logged-in Chrome (see bridge.ts). Everything
   * downstream of here (sessions, events, timeouts) is identical either way,
   * which is the point: the instruments never learn which one they are on.
   */
  connectTransport(transport: CdpTransport): Promise<void> {
    this.transport = transport;
    return transport
      .open({
        message: (data) => this.handleMessage(data),
        // Post-connect failure of either kind strands every in-flight
        // command, so both flush: 'close' may not fire on all platforms.
        close: (err) => this.flushPending(err ?? new Error(CDP_CLOSED_MESSAGE)),
        error: (err) => this.flushPending(err),
      })
      .then(() => {
        this.connected = true;
      });
  }

  private handleMessage(data: string): void {
    try {
      const msg: CdpResponse = JSON.parse(data);
      if (msg.id !== undefined && this.pendingCommands.has(msg.id)) {
        const handler = this.pendingCommands.get(msg.id)!;
        this.pendingCommands.delete(msg.id);
        if (msg.error) {
          handler.reject(new Error(`CDP error ${msg.error.code}: ${msg.error.message}`));
        } else {
          handler.resolve(msg);
        }
      } else if (msg.method) {
        const listeners = this.eventListeners.get(msg.method);
        if (listeners) {
          for (const fn of listeners) {
            try {
              fn(msg.params ?? {}, msg.sessionId);
            } catch {
              /* isolate per-listener errors */
            }
          }
        }
      }
    } catch {
      // ignore malformed messages
    }
  }

  send<T = Record<string, unknown>>(
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string,
    timeoutMs: number = DEFAULT_CDP_SEND_TIMEOUT_MS,
  ): Promise<T> {
    return new Promise((resolve, reject) => {
      if (!this.transport || !this.connected) {
        reject(new Error('CDP not connected'));
        return;
      }
      // Cap in-flight commands to prevent unbounded Map growth
      if (this.pendingCommands.size >= 1000) {
        reject(new Error('CDP command queue full (>1000 in-flight commands)'));
        return;
      }
      const id = this.nextId++;
      const cmd: CdpCommand = { id, method, params };
      if (sessionId) cmd.sessionId = sessionId;

      // This timer is deliberately NOT unref'd. It is the backstop for the
      // exact case described at the top of this file — a socket that dies
      // without ever firing 'close'/'error', so flushPending() never runs.
      // send()'s promise is awaited by essentially every caller; an unref'd
      // timer cannot hold the event loop open, so Node would drain and exit
      // (status 0, no output) instead of rejecting with a timeout the caller
      // can report. Every settle path below clears it, so a command that gets
      // its response never keeps the loop alive.
      let timer: ReturnType<typeof setTimeout> | undefined;
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          this.pendingCommands.delete(id);
          reject(new Error(`CDP command "${method}" timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      }

      this.pendingCommands.set(id, {
        resolve: (r) => {
          if (timer) clearTimeout(timer);
          resolve((r.result ?? {}) as T);
        },
        reject: (e) => {
          if (timer) clearTimeout(timer);
          reject(e);
        },
        timer,
      });
      this.transport.send(JSON.stringify(cmd)).catch((err) => {
        if (timer) clearTimeout(timer);
        this.pendingCommands.delete(id);
        reject(err);
      });
    });
  }

  on(event: string, fn: (params: Record<string, unknown>, sessionId?: string) => void): () => void {
    if (!this.eventListeners.has(event)) {
      this.eventListeners.set(event, new Set());
    }
    const listeners = this.eventListeners.get(event)!;
    // Cap listeners per event to prevent unbounded Set growth
    if (listeners.size >= 100) {
      throw new Error(`CDP event listener limit reached for event: ${event}`);
    }
    listeners.add(fn);
    return () => this.eventListeners.get(event)?.delete(fn);
  }

  once(event: string, sessionId?: string): Promise<Record<string, unknown>> {
    const [promise] = this.onceWithOff(event, sessionId);
    return promise;
  }

  onceWithOff(event: string, sessionId?: string): [Promise<Record<string, unknown>>, () => void] {
    let off: () => void = () => {};
    const promise = new Promise<Record<string, unknown>>((resolve) => {
      off = this.on(event, (params, sid) => {
        if (sessionId !== undefined && sid !== sessionId) return;
        off();
        resolve(params);
      });
    });
    return [promise, () => off()];
  }

  close(): void {
    this.flushPending(new Error(CDP_CLOSED_MESSAGE));
    this.transport?.close();
    this.transport = null;
    this.eventListeners.clear();
  }

  isConnected(): boolean {
    return this.connected;
  }
}

const CDP_RESPONSE_SIZE_LIMIT = 10 * 1024 * 1024; // 10 MB

async function readCdpJson(res: Response): Promise<unknown> {
  const text = await res.text();
  if (text.length > CDP_RESPONSE_SIZE_LIMIT) {
    throw new Error(`CDP response too large: ${text.length} bytes`);
  }
  return JSON.parse(text);
}

export async function fetchTargets(port: number): Promise<CdpTarget[]> {
  const res = await fetch(`http://127.0.0.1:${port}/json/list`);
  if (!res.ok) throw new Error(`Failed to fetch targets: ${res.statusText}`);
  return readCdpJson(res) as Promise<CdpTarget[]>;
}

export async function fetchNewTarget(port: number, url: string): Promise<CdpTarget> {
  // Chrome v92+ requires PUT for /json/new; GET returns 405. URL must be encoded.
  const res = await fetch(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(url)}`, {
    method: 'PUT',
  });
  if (!res.ok) throw new Error(`Failed to create target: ${res.statusText}`);
  return readCdpJson(res) as Promise<CdpTarget>;
}

export interface BrowserPage {
  url(): Promise<string>;
  evaluate<T>(expression: string): Promise<T>;
  close(): Promise<void>;
}

export async function createBrowserPage(
  url: string,
  port = DEFAULT_CDP_PORT,
): Promise<BrowserPage> {
  const target = await fetchNewTarget(port, url);
  const wsDebuggerUrl = target.webSocketDebuggerUrl;
  if (!wsDebuggerUrl) {
    throw new Error(
      'Chrome did not return a WebSocket debugger URL. Ensure Chrome is running with --remote-debugging-port=' +
        port,
    );
  }

  const closeTab = async (): Promise<void> => {
    try {
      await fetch(`http://127.0.0.1:${port}/json/close/${encodeURIComponent(target.id)}`, {
        method: 'GET',
      });
    } catch {
      // best-effort: tab may already be gone
    }
  };

  const client = new CdpClient();
  try {
    await client.connect(wsDebuggerUrl);

    await client.send('Page.enable');
    await client.send('Runtime.enable');

    const loadPromise = client.once('Page.loadEventFired');
    await client.send('Page.navigate', { url });
    await Promise.race([
      loadPromise,
      new Promise<void>((_, reject) =>
        AbortSignal.timeout(30_000).addEventListener('abort', () =>
          reject(new Error('Page load timeout after 30s')),
        ),
      ),
    ]);
  } catch (err) {
    client.close();
    // The tab was opened above; leaving it would orphan one per failed call.
    await closeTab();
    throw err;
  }

  return {
    url: async () => {
      const result = await client.send<{ result: { value: string } }>('Runtime.evaluate', {
        expression: 'location.href',
        returnByValue: true,
      });
      return result.result.value;
    },
    evaluate: async <T>(expression: string): Promise<T> => {
      const result = await client.send<{
        result: { value: T };
        exceptionDetails?: { text: string };
      }>('Runtime.evaluate', {
        expression,
        returnByValue: true,
      });
      if (result.exceptionDetails) {
        throw new Error(`JS evaluation failed: ${result.exceptionDetails.text}`);
      }
      return result.result.value;
    },
    close: async (): Promise<void> => {
      client.close();
      await closeTab();
    },
  };
}
