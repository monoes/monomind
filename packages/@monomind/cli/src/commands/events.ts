/**
 * `monomind events` — headless JSONL tail of the dashboard's live event
 * stream (/api/mastermind-stream), so scripts can pipe it into jq or a log
 * file without opening a browser. Uses the same control.json/dashboard-token
 * auth pattern `org mark-complete` already uses (org.ts).
 */

import { monomindDir } from '../utils/setup-dir.mjs';
import { readFileSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { join, resolve } from 'node:path';
import { output } from '../output.js';
import type { Command, CommandContext, CommandResult } from '../types.js';
import {
  type DashboardSession,
  dashboardTokens,
  loopbackOrigin,
  openDashboard,
} from '../utils/dashboard-endpoint.js';

const CHECK_TIMEOUT_MS = 5_000;

export const eventsCommand: Command = {
  name: 'events',
  description:
    'Stream live org events from the dashboard as JSONL (headless, for piping into other tools)',
  examples: [
    {
      command: 'monomind events',
      description: 'Stream events from the running dashboard to stdout as JSONL',
    },
    { command: 'monomind events | jq .type', description: 'Pipe events into jq for filtering' },
  ],
  action: async (ctx: CommandContext): Promise<CommandResult> => {
    const cwd = resolve(ctx.cwd || process.cwd());

    let ctrlUrl = 'http://localhost:4242';
    try {
      const ctl = JSON.parse(readFileSync(join(monomindDir(cwd), 'control.json'), 'utf8')) as {
        url?: string;
      };
      if (ctl.url) ctrlUrl = ctl.url;
    } catch {
      /* default */
    }

    const origin = loopbackOrigin(ctrlUrl);
    if (!origin) {
      output.printError(
        'The url in .monomind/control.json is not a loopback address, so it was not contacted.',
        'The dashboard token is only sent to this machine. Remove the url to use http://localhost:4242.',
      );
      return { success: false, exitCode: 1 };
    }

    const controller = new AbortController();
    // The time the server has to prove itself; the stream itself has no limit.
    const check = new AbortController();
    const timer = setTimeout(() => check.abort(), CHECK_TIMEOUT_MS);

    let session: DashboardSession | null = null;
    let res: IncomingMessage;
    try {
      const tokens = dashboardTokens([monomindDir(cwd)], origin);
      session = await openDashboard(origin, tokens, { signal: check.signal });
      if (!session) {
        output.printError(
          `No verified dashboard at ${origin}, so nothing was sent to it.`,
          'Start or restart "monomind ui" in this project: it must hold this project\'s dashboard-token.',
        );
        return { success: false, exitCode: 1 };
      }
      res = await session.send({
        path: `/api/mastermind-stream?project=${encodeURIComponent(cwd)}`,
        signal: controller.signal,
      });
    } catch (err) {
      session?.close();
      output.printError(
        `Dashboard unreachable at ${origin} — is "monomind ui" running?`,
        err instanceof Error ? err.message : String(err),
      );
      return { success: false, exitCode: 1 };
    } finally {
      clearTimeout(timer);
    }

    const status = res.statusCode ?? 0;
    if (status < 200 || status >= 300) {
      session.close();
      output.printError(`Dashboard rejected the events stream (HTTP ${status})`);
      return { success: false, exitCode: 1 };
    }

    const decoder = new TextDecoder();
    let buffer = '';

    const onSigint = () => controller.abort();
    process.once('SIGINT', onSigint);

    try {
      for await (const value of res) {
        buffer += decoder.decode(value as Buffer, { stream: true });

        let sepIndex: number;
        while ((sepIndex = buffer.indexOf('\n\n')) !== -1) {
          const frame = buffer.slice(0, sepIndex);
          buffer = buffer.slice(sepIndex + 2);
          for (const line of frame.split('\n')) {
            if (line.startsWith('data:')) {
              const payload = line.slice(5).trim();
              if (payload) process.stdout.write(`${payload}\n`);
            }
          }
        }
      }
    } catch (err) {
      if (!controller.signal.aborted) {
        output.printError(
          'Events stream ended unexpectedly',
          err instanceof Error ? err.message : String(err),
        );
        return { success: false, exitCode: 1 };
      }
    } finally {
      process.removeListener('SIGINT', onSigint);
      session.close();
    }

    return { success: true };
  },
};
