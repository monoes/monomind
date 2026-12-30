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

/**
 * Start the Monograph web UI server.
 * If the server is already running, returns the existing URL.
 */
export async function serveMonograph(options: ServeOptions): Promise<ServeResult> {
  const { port = 7374, open = false, db, repoRoot } = options;

  if (isServerRunning()) {
    const url = getActiveUrl() ?? `http://localhost:${port}`;
    return { url, status: 'already_running' };
  }

  const handle = await startServer({ port, db, repoRoot });

  if (open) {
    // Use spawn with an argument array to avoid shell injection via URL characters
    const { spawn } = await import('node:child_process');
    const [bin, ...args] =
      process.platform === 'win32'
        ? ['cmd', '/c', 'start', '', handle.url]
        : process.platform === 'darwin'
          ? ['open', handle.url]
          : ['xdg-open', handle.url];
    spawn(bin as string, args, { stdio: 'ignore', detached: true }).unref();
  }

  return { url: handle.url, status: 'started' };
}
