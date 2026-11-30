import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type http from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  closeListeners,
  genuine,
  writeIdentity,
} from '../../../../../tests/hooks/fake-dashboard.mjs';
import { eventsCommand } from '../commands/events.js';
import type { CommandContext } from '../types.js';

describe('monomind events — headless JSONL tail of /api/mastermind-stream', () => {
  let cwd: string;
  let receivedAuthHeader: string | undefined;

  beforeEach(async () => {
    cwd = mkdtempSync(join(tmpdir(), 'events-cmd-'));
    mkdirSync(join(cwd, '.monomind'), { recursive: true });
    receivedAuthHeader = undefined;

    const home = join(cwd, 'home');
    writeIdentity(home);
    // Spied, not set through HOME: a worker thread's env does not reach homedir().
    vi.spyOn(createRequire(import.meta.url)('node:os'), 'homedir').mockReturnValue(home);
    const dash = await genuine({
      proves: { holds: 'test-token-xyz' },
      reply: (req: http.IncomingMessage, res: http.ServerResponse) => {
        receivedAuthHeader = req.headers['x-monomind-token'] as string | undefined;
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(': connected\n\n');
        res.write(`data: ${JSON.stringify({ type: 'status', msg: 'hello' })}\n\n`);
        res.write(': ping\n\n');
        res.write(`data: ${JSON.stringify({ type: 'status', msg: 'world' })}\n\n`);
        res.end();
      },
    });

    writeFileSync(join(cwd, '.monomind', 'control.json'), JSON.stringify({ url: dash.url }));
    writeFileSync(join(cwd, '.monomind', 'dashboard-token'), 'test-token-xyz');
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await closeListeners();
    rmSync(cwd, { recursive: true, force: true });
  });

  function ctx(): CommandContext {
    return { args: [], flags: { _: [] }, cwd, interactive: false };
  }

  it('prints each SSE data frame as one JSONL line to stdout, skipping comments/pings', async () => {
    const lines: string[] = [];
    const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: any) => {
      lines.push(String(chunk));
      return true;
    });

    const result = await eventsCommand.action?.(ctx());

    writeSpy.mockRestore();

    expect(result?.success).toBe(true);
    const joined = lines.join('');
    expect(joined).toContain(JSON.stringify({ type: 'status', msg: 'hello' }));
    expect(joined).toContain(JSON.stringify({ type: 'status', msg: 'world' }));
    expect(joined).not.toContain('connected');
    expect(joined).not.toContain('ping');
  });

  it('sends the dashboard-token as x-monomind-token', async () => {
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    await eventsCommand.action?.(ctx());
    vi.restoreAllMocks();
    expect(receivedAuthHeader).toBe('test-token-xyz');
  });

  it('fails cleanly with a clear error when the dashboard is unreachable', async () => {
    await closeListeners();
    const result = await eventsCommand.action?.(ctx());
    expect(result?.success).toBe(false);
    expect(result?.exitCode).toBe(1);
  });
});
