/**
 * CLI UI / Dashboard Command
 * Starts the Monomind Neural Control Room (web dashboard server)
 */

import * as path from 'node:path';
import { output } from '../output.js';
import type { Command, CommandContext, CommandResult } from '../types.js';
import { isOwnDashboard } from '../utils/dashboard-endpoint.js';
import { monomindDir } from '../utils/setup-dir.mjs';

const LOGIN_CONFIRM_MS = 10_000;

/** Who holds the port: this user's own dashboard, proven on a fresh challenge,
 *  something else, or nothing. A login link logs in whoever receives it, so one
 *  is made only for the first. */
async function dashboardOn(port: number): Promise<'own' | 'unproven' | 'silent'> {
  try {
    const signal = AbortSignal.timeout(2000);
    return (await isOwnDashboard(`http://127.0.0.1:${port}`, { signal })) ? 'own' : 'unproven';
  } catch {
    return 'silent';
  }
}

const unproven = (port: number): string =>
  `The program on port ${port} did not prove it is your dashboard, so no login link was made. ` +
  'If it is a dashboard from an older monomind version, restart it.';

/** How to open a dashboard that was started without a browser. The login link
 *  is a credential, so it goes to a terminal only, never into a log. */
async function printOpenHint(port: number, url: string): Promise<void> {
  output.printInfo(`Open it with: monomind ui open --port ${port}`);
  if (!process.stdout.isTTY) return;
  if ((await dashboardOn(port)) !== 'own') {
    output.printWarning(unproven(port));
    return;
  }
  try {
    const { issueLoginNonce } = await import('../ui/human-auth.mjs');
    output.writeln(
      `  or visit ${url.replace('//localhost:', '//127.0.0.1:')}/?login=${issueLoginNonce()} (valid once, for 10 minutes)`,
    );
  } catch {
    /* no link can be issued — the command above says why */
  }
}

/** `monomind dashboard open` — a one-time login link to the running dashboard
 *  (ui/human-auth.mjs). The dashboard only acts for a browser opened this
 *  way; a link is valid once, for ten minutes. */
const openSubcommand: Command = {
  name: 'open',
  description: 'Open the running dashboard in your browser with a one-time login link',
  options: [
    {
      name: 'port',
      short: 'p',
      description: 'Dashboard port (default: from control.json, else 4242)',
      type: 'number',
    },
    {
      name: 'print',
      description: 'Print the login link instead of opening a browser (e.g. over SSH)',
      type: 'boolean',
      default: false,
    },
  ],
  action: async (ctx: CommandContext): Promise<CommandResult> => {
    const { existsSync, readFileSync } = await import('node:fs');
    let port = Number(ctx.flags.port) || 0;
    if (!port) {
      const control = path.join(monomindDir(ctx.cwd), 'control.json');
      try {
        if (existsSync(control)) port = Number(JSON.parse(readFileSync(control, 'utf8')).port) || 0;
      } catch {
        /* fall back to the default port */
      }
    }
    port ||= 4242;
    const found = await dashboardOn(port);
    if (found !== 'own') {
      output.printError(
        found === 'silent'
          ? `No dashboard answers on port ${port} — start one with \`monomind ui --port ${port}\`.`
          : unproven(port),
      );
      return { success: false, exitCode: 1 };
    }
    let nonce: string;
    try {
      const auth = await import('../ui/human-auth.mjs');
      nonce = auth.issueLoginNonce();
    } catch (error) {
      output.printError(
        `Cannot issue a login link: ${error instanceof Error ? error.message : String(error)}`,
      );
      return { success: false, exitCode: 1 };
    }
    // The address the proof came from: another program may hold this port on [::1].
    const url = `http://127.0.0.1:${port}/?login=${nonce}`;
    if (ctx.flags.print) {
      output.writeln(url);
      output.printInfo('Valid once, for 10 minutes.');
      return { success: true, data: { url } };
    }
    const serverMod = await import('../ui/server.mjs');
    await serverMod.openUrl(url);
    const auth = await import('../ui/human-auth.mjs');
    const deadline = Date.now() + LOGIN_CONFIRM_MS;
    while (!auth.loginNonceUsed(nonce) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    if (auth.loginNonceUsed(nonce)) {
      output.printSuccess(
        `Opened the dashboard on port ${port} (login link valid once, for 10 minutes). This browser stays logged in.`,
      );
      return { success: true, data: { port } };
    }
    // The link is issued and still valid, so this is not a failure of the command
    // (exit 0) unless the dashboard stopped answering meanwhile (exit 1).
    const reachable = (await dashboardOn(port)) === 'own';
    output.printWarning(
      `The browser did not load the login link within ${LOGIN_CONFIRM_MS / 1000}s. It is still unused and valid for 10 minutes.`,
    );
    output.writeln('  - Close stale dashboard tabs and run `monomind ui open` again.');
    output.writeln(
      '  - Or run `monomind ui open --print` and paste the link into the browser address bar.',
    );
    output.writeln(
      reachable
        ? '  - The dashboard is answering on this port; the browser launch is what failed.'
        : `  - Nothing answers on port ${port}: start the dashboard with \`monomind ui\`.`,
    );
    return reachable
      ? { success: true, data: { port, confirmed: false } }
      : { success: false, exitCode: 1 };
  },
};

/** `monomind dashboard logout` — revoke every dashboard browser session. */
const logoutSubcommand: Command = {
  name: 'logout',
  description: 'Revoke all dashboard browser sessions (log every browser out)',
  action: async (): Promise<CommandResult> => {
    const auth = await import('../ui/human-auth.mjs');
    const n = auth.revokeAllSessions();
    output.printSuccess(`Revoked ${n} dashboard session${n === 1 ? '' : 's'}.`);
    return { success: true, data: { revoked: n } };
  },
};

export const uiCommand: Command = {
  name: 'ui',
  aliases: ['dashboard'],
  description: 'Start the Monomind Neural Control Room (web UI dashboard)',
  subcommands: [openSubcommand, logoutSubcommand],
  options: [
    {
      name: 'port',
      short: 'p',
      description: 'Port to bind the dashboard server to (default: 4242)',
      type: 'number',
      default: 4242,
    },
    {
      name: 'open',
      description: 'Open browser automatically',
      type: 'boolean',
      default: true,
    },
    {
      name: 'no-open',
      description: 'Do not open browser automatically',
      type: 'boolean',
      default: false,
    },
    {
      name: 'project-dir',
      short: 'd',
      description: 'Project root directory (defaults to current working directory)',
      type: 'string',
    },
  ],
  examples: [
    { command: 'monomind ui', description: 'Start the Neural Control Room on port 4242' },
    { command: 'monomind ui --no-open', description: 'Start server without opening browser' },
    { command: 'monomind ui --port 4300', description: 'Start on a custom port' },
    { command: 'monomind dashboard', description: 'Alias for monomind ui' },
    {
      command: 'monomind dashboard open',
      description: 'Log a browser in to the running dashboard',
    },
  ],
  action: async (ctx: CommandContext): Promise<CommandResult> => {
    const rawPort = ctx.flags.port as number | undefined;
    const port = Number.isInteger(rawPort) && (rawPort as number) > 0 ? (rawPort as number) : 4242;
    const openBrowser = ctx.flags.open !== false && !ctx.flags['no-open'];
    const projectDir = (ctx.flags['project-dir'] as string) || ctx.cwd;

    try {
      // Dynamic import of the UI server module
      const serverMod = await import('../ui/server.mjs');
      const startResult = await serverMod.startServer({
        port,
        openBrowser,
        projectDir: path.resolve(projectDir),
        // #308: only a dir the user actually named sets the monomind home —
        // the cwd default above must not, or a dashboard started from a
        // subdirectory silently relocates its project's state there.
        projectDirExplicit: Boolean(ctx.flags['project-dir']),
      });

      // #477: this project's dashboard is already served by another process —
      // nothing was started here, so report it and return instead of waiting.
      if (startResult.alreadyRunning) {
        output.printInfo(
          `Neural Control Room already running at ${startResult.url} (pid ${startResult.pid})`,
        );
        if (!openBrowser) await printOpenHint(startResult.port, startResult.url);
        if (ctx.flags.format === 'json') {
          output.printJson({
            port: startResult.port,
            url: startResult.url,
            projectDir: path.resolve(projectDir),
            running: true,
            alreadyRunning: true,
          });
        }
        return { success: true, data: { port: startResult.port, url: startResult.url } };
      }

      output.writeln();
      output.printSuccess(
        `Monomind Neural Control Room running at ${startResult.url} (port ${startResult.port})`,
      );
      if (!openBrowser) await printOpenHint(startResult.port, startResult.url);
      output.printInfo('Press Ctrl+C to stop the dashboard server.');
      output.writeln();

      if (ctx.flags.format === 'json') {
        output.printJson({
          port: startResult.port,
          url: startResult.url,
          projectDir: path.resolve(projectDir),
          running: true,
        });
      }

      // Keep process running in foreground
      await new Promise<void>((resolve) => {
        const handleSignal = () => {
          process.removeListener('SIGINT', handleSignal);
          process.removeListener('SIGTERM', handleSignal);
          resolve();
        };
        process.once('SIGINT', handleSignal);
        process.once('SIGTERM', handleSignal);
      });

      return {
        success: true,
        data: {
          port: startResult.port,
          url: startResult.url,
        },
      };
    } catch (error) {
      output.printError(
        `Failed to start Neural Control Room: ${error instanceof Error ? error.message : String(error)}`,
      );
      return { success: false, exitCode: 1 };
    }
  },
};

export default uiCommand;
