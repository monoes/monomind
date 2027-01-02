import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { closeBrowser, findChrome } from '../browser/browser.js';
import type { CdpClient } from '../browser/cdp.js';
import {
  clearConsoleMessages,
  clearPageErrors,
  setupConsoleCapture,
  teardownConsoleCapture,
} from '../browser/console-log.js';
import browseCommand, { disconnectSession } from '../cli/commands.js';
import { consoleLogCommand, errorsCommand } from '../cli/commands-data.js';
import { session } from '../cli/session.js';
import type { CommandContext } from '../cli/types.js';

function hasLocalChrome(): boolean {
  try {
    findChrome();
    return true;
  } catch {
    return false;
  }
}

function makeCtx(args: string[] = [], flags: Record<string, unknown> = {}): CommandContext {
  return {
    args,
    flags: { _: [], ...flags } as CommandContext['flags'],
    cwd: process.cwd(),
    interactive: false,
  };
}

describe('console and errors commands detect one-shot invocation', () => {
  let stdout = '';
  let stderr = '';

  afterEach(() => {
    vi.restoreAllMocks();
    teardownConsoleCapture('S-live');
    clearConsoleMessages();
    clearPageErrors();
    session.client = null;
    session.sessionId = '';
    session.targetId = '';
  });

  function captureOutput(): void {
    stdout = '';
    stderr = '';
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
      stdout += String(chunk);
      return true;
    });
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
      stderr += String(chunk);
      return true;
    });
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      stdout += `${args.map(String).join(' ')}\n`;
    });
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      stderr += `${args.map(String).join(' ')}\n`;
    });
  }

  it('errors returns success:false and refuses "No page errors" when nothing was captured', async () => {
    captureOutput();
    session.client = null;
    session.sessionId = '';

    const res = await errorsCommand.action!(makeCtx());
    expect(res?.success).toBe(false);
    expect(stdout + stderr).not.toContain('No page errors');
    expect(stdout + stderr).toContain(
      'nothing was captured: run open, wait and errors inside one browse batch, or use browse report',
    );
  });

  it('errors --json returns success:false with captured:false when nothing was captured', async () => {
    captureOutput();
    session.client = null;
    session.sessionId = '';

    const res = await errorsCommand.action!(makeCtx([], { json: true }));
    expect(res?.success).toBe(false);
    const parsed = JSON.parse(stdout);
    expect(parsed.captured).toBe(false);
    expect(parsed.error).toContain('nothing was captured');
  });

  it('console returns success:false (text and --json) when nothing was captured', async () => {
    captureOutput();
    session.client = null;
    session.sessionId = '';

    const textRes = await consoleLogCommand.action!(makeCtx());
    expect(textRes?.success).toBe(false);
    expect(stdout + stderr).toContain('nothing was captured');

    stdout = '';
    stderr = '';
    const jsonRes = await consoleLogCommand.action!(makeCtx([], { json: true }));
    expect(jsonRes?.success).toBe(false);
    const parsed = JSON.parse(stdout);
    expect(parsed.captured).toBe(false);
  });

  it('errors and console succeed when attached to an active in-process connection', async () => {
    captureOutput();
    const listeners = new Map<
      string,
      Set<(params: Record<string, unknown>, sid?: string) => void>
    >();
    const fakeClient = {
      isConnected: () => true,
      on: (event: string, fn: (params: Record<string, unknown>, sid?: string) => void) => {
        if (!listeners.has(event)) listeners.set(event, new Set());
        listeners.get(event)!.add(fn);
        return () => listeners.get(event)?.delete(fn);
      },
      close: () => undefined,
    } as unknown as CdpClient;

    setupConsoleCapture(fakeClient, 'S-live');
    session.client = fakeClient;
    session.sessionId = 'S-live';

    const cleanRes = await errorsCommand.action!(makeCtx());
    expect(cleanRes?.success).toBe(true);
    expect(stdout + stderr).toContain('No page errors');

    stdout = '';
    stderr = '';
    for (const fn of listeners.get('Runtime.exceptionThrown') ?? []) {
      fn(
        {
          exceptionDetails: {
            exception: { description: 'Error: live boom' },
            url: 'test.js',
            lineNumber: 7,
          },
        },
        'S-live',
      );
    }
    const errRes = await errorsCommand.action!(makeCtx());
    expect(errRes?.success).toBe(true);
    expect(stdout).toContain('Error: live boom');
  });
});

// reason: needs an installed Chrome; CI runs it where one is present.
describe.skipIf(!hasLocalChrome())('headless Chrome one-shot vs batch errors', () => {
  const openCmd = browseCommand.subcommands!.find((c) => c.name === 'open')!;
  const errorsCmd = browseCommand.subcommands!.find((c) => c.name === 'errors')!;
  const batchCmd = browseCommand.subcommands!.find((c) => c.name === 'batch')!;
  const closeCmd = browseCommand.subcommands!.find((c) => c.name === 'close')!;

  const throwingUrl = `data:text/html,${encodeURIComponent(
    '<!doctype html><script>setTimeout(() => { throw new Error("boom-from-throwing-page"); }, 30);</script><p>hi</p>',
  )}`;

  let prevCwd = '';
  let testCwd = '';

  beforeAll(() => {
    prevCwd = process.cwd();
    testCwd = mkdtempSync(join(tmpdir(), 'monobrowse-oneshot-'));
    process.chdir(testCwd);
  });

  afterAll(async () => {
    await closeCmd.action!(makeCtx()).catch(() => undefined);
    if (session.port) {
      await closeBrowser(session.client, session.port).catch(() => undefined);
    }
    disconnectSession();
    if (prevCwd) process.chdir(prevCwd);
    if (testCwd) rmSync(testCwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('one-shot open followed by disconnected errors exits non-zero without printing "No page errors"', async () => {
    let out = '';
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
      out += String(chunk);
      return true;
    });
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
      out += String(chunk);
      return true;
    });
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      out += `${args.map(String).join(' ')}\n`;
    });
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      out += `${args.map(String).join(' ')}\n`;
    });

    try {
      await openCmd.action!(makeCtx([throwingUrl]));
      // Simulate end of one-shot `browse open` CLI process
      disconnectSession();

      out = '';
      const res = await errorsCmd.action!(makeCtx());
      expect(res?.success).toBe(false);
      expect(out).not.toContain('No page errors');
      expect(out).toContain('nothing was captured');
    } finally {
      vi.restoreAllMocks();
      await closeCmd.action!(makeCtx()).catch(() => undefined);
    }
  }, 20_000);

  it('batch form captures and lists the thrown page error', async () => {
    let out = '';
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
      out += String(chunk);
      return true;
    });
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
      out += String(chunk);
      return true;
    });
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      out += `${args.map(String).join(' ')}\n`;
    });
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      out += `${args.map(String).join(' ')}\n`;
    });

    try {
      const res = await batchCmd.action!(
        makeCtx([`open ${throwingUrl}`, 'wait --ms 250', 'errors']),
      );
      expect(res?.success).toBe(true);
      expect(out).toContain('boom-from-throwing-page');
    } finally {
      vi.restoreAllMocks();
      await closeCmd.action!(makeCtx()).catch(() => undefined);
    }
  }, 20_000);
});
