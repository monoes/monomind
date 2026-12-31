import type { Server } from 'node:http';
import { createServer } from 'node:http';
import type Database from 'better-sqlite3';
import type { NextFunction, Request, Response } from 'express';
import { loadVendorScript } from '../export/vendor.js';
import { setupApiRoutes } from './api.js';
import { createLaunchCodeStore, createTokenAuthMiddleware, generateAccessToken } from './auth.js';
import { getReactUiHtml } from './react-ui.js';

// ── Types ─────────────────────────────────────────────────────────────────────

export interface ServerOptions {
  port?: number;
  db: Database.Database;
  repoRoot?: string;
}

export interface ServerHandle {
  url: string;
  token: string;
  createLaunchUrl: () => string;
  stop: () => Promise<void>;
}

// ── Singleton tracking ────────────────────────────────────────────────────────

let activeServer: Server | null = null;
let activeUrl: string | null = null;

export function isServerRunning(): boolean {
  return activeServer !== null;
}

export async function stopActiveServer(): Promise<void> {
  const server = activeServer;
  activeServer = null;
  activeUrl = null;
  if (!server) return;
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
}

// ── startServer ───────────────────────────────────────────────────────────────

export async function startServer(options: ServerOptions): Promise<ServerHandle> {
  const { db, port = 7374, repoRoot } = options;

  // Dynamically import express to keep it optional at module load time
  const { default: express } = await import('express');

  const token = generateAccessToken();
  const launchCodes = createLaunchCodeStore();
  let boundPort: number | undefined;
  const app = express();
  app.disable('x-powered-by');

  // Verify the Host header refers to localhost before inspecting request bodies
  app.use((req, res, next) => {
    const host = (req.headers.host ?? '').split(':')[0].toLowerCase();
    if (host !== 'localhost' && host !== '127.0.0.1' && host !== '::1' && host !== '') {
      res.status(403).json({ error: 'Forbidden' });
      return;
    }
    next();
  });

  // Require the per-start access token on every route before parsing bodies
  app.use(createTokenAuthMiddleware(token, () => boundPort, launchCodes));

  // Parse JSON request bodies only for verified, authenticated requests
  app.use(express.json());

  // Mount API routes
  setupApiRoutes(app, db, { repoRoot });

  // Serve shipped vendor scripts locally (used by web/ui/index.html)
  app.get('/vendor/graphology.umd.min.js', (_req, res) => {
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    res.send(loadVendorScript('graphology.umd.min.js'));
  });
  app.get('/vendor/sigma.min.js', (_req, res) => {
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    res.send(loadVendorScript('sigma.min.js'));
  });

  // Serve React SPA
  const reactHtml = getReactUiHtml();
  app.get('/', (_req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(reactHtml);
  });
  app.get('/index.html', (_req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(reactHtml);
  });

  app.use((_req, res) => {
    res.status(404).json({ error: 'Not found' });
  });

  // Return concise JSON error payloads without stack traces or file paths
  app.use(
    (
      err: { status?: number; statusCode?: number },
      _req: Request,
      res: Response,
      next: NextFunction,
    ) => {
      if (res.headersSent) {
        next(err);
        return;
      }
      const rawStatus =
        typeof err?.status === 'number'
          ? err.status
          : typeof err?.statusCode === 'number'
            ? err.statusCode
            : 500;
      const status = rawStatus >= 400 && rawStatus < 600 ? rawStatus : 500;
      const message =
        status === 400
          ? 'Bad request'
          : status === 413
            ? 'Payload too large'
            : status === 415
              ? 'Unsupported media type'
              : status >= 500
                ? 'Internal server error'
                : 'Request error';
      if (status >= 500) {
        console.error('[web error]', err);
      }
      res.status(status).json({ error: message });
    },
  );

  const server = createServer(app);

  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(port, '127.0.0.1', () => {
      const addr = server.address();
      const actualPort = typeof addr === 'object' && addr ? addr.port : port;
      boundPort = actualPort;
      const url = `http://127.0.0.1:${actualPort}/?token=${token}`;
      const createLaunchUrl = (): string => {
        const code = launchCodes.issue();
        return `http://127.0.0.1:${actualPort}/?code=${code}`;
      };
      activeServer = server;
      activeUrl = url;

      resolve({
        url,
        token,
        createLaunchUrl,
        stop: () =>
          new Promise<void>((res) => {
            server.close(() => res());
            if (activeServer === server) {
              activeServer = null;
              activeUrl = null;
            }
          }),
      });
    });
  });
}

export function getActiveUrl(): string | null {
  return activeUrl;
}
