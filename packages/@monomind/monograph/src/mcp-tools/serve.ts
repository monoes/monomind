import type Database from 'better-sqlite3';
import { getActiveUrl, isServerRunning, startServer } from '../web/server.js';

export interface ServeOptions {
  port?: number;
  open?: boolean;
  db: Database.Database;
  repoRoot?: string;
}

export interface ServeResult {
  url: string;
  status: 'started' | 'already_running';
}

function getBrowserOpenCommand(
  targetUrl: string,
  platform: NodeJS.Platform = process.platform,
): { bin: string; args: string[] } {
  if (platform === 'win32') {
    return { bin: 'cmd', args: ['/c', 'start', '', targetUrl] };
  }
  if (platform === 'darwin') {
    return { bin: 'open', args: [targetUrl] };
  }
  return { bin: 'xdg-open', args: [targetUrl] };
}

/**
 * Open a single-use browser launch URL in the default browser.
 * Failures to start the browser are ignored so the caller still receives the URL.
 */
async function openBrowser(targetUrl: string): Promise<void> {
  try {
    const { spawn } = await import('node:child_process');
    const { bin, args } = getBrowserOpenCommand(targetUrl);
    const child = spawn(bin, args, { stdio: 'ignore', detached: true, windowsHide: true });
    child.on?.('error', () => {
      // Ignore asynchronous browser launch failures
    });
    child.unref?.();
  } catch {
    // Ignore synchronous browser launch failures
  }
}

/**
 * Start the Monograph web UI server.
 * If the server is already running, returns the existing URL.
 */
export async function serveMonograph(options: ServeOptions): Promise<ServeResult> {
  const { port = 7374, open = false, db, repoRoot } = options;

  if (isServerRunning()) {
    const url = getActiveUrl() ?? `http://127.0.0.1:${port}`;
    return { url, status: 'already_running' };
  }

  const handle = await startServer({ port, db, repoRoot });

  if (open) {
    await openBrowser(handle.createLaunchUrl());
  }

  return { url: handle.url, status: 'started' };
}
