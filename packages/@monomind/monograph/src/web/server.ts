import type { Server } from 'node:http';
import { createServer } from 'node:http';
import type Database from 'better-sqlite3';
import { loadVendorScript } from '../export/vendor.js';
import { setupApiRoutes } from './api.js';
import { getReactUiHtml } from './react-ui.js';

// ── Types ─────────────────────────────────────────────────────────────────────

export interface ServerOptions {
  port?: number;
  db: Database.Database;
  repoRoot?: string;
}

export interface ServerHandle {
  url: string;
  stop: () => Promise<void>;
}

// ── Singleton tracking ────────────────────────────────────────────────────────

let activeServer: Server | null = null;
let activeUrl: string | null = null;

export function isServerRunning(): boolean {
  return activeServer !== null;
}

// ── startServer ───────────────────────────────────────────────────────────────

export async function startServer(options: ServerOptions): Promise<ServerHandle> {
  const { db, port = 7374, repoRoot } = options;

  // Dynamically import express to keep it optional at module load time
  const { default: express } = await import('express');

  const app = express();
  app.use(express.json());

  // DNS rebinding protection: reject requests with a Host header that isn't localhost
  app.use((req, res, next) => {
    const host = (req.headers.host ?? '').split(':')[0].toLowerCase();
    if (host !== 'localhost' && host !== '127.0.0.1' && host !== '::1' && host !== '') {
      res.status(403).json({ error: 'Forbidden' });
      return;
    }
    next();
  });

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

  const server = createServer(app);

  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(port, '127.0.0.1', () => {
      const addr = server.address();
      const actualPort = typeof addr === 'object' && addr ? addr.port : port;
      const url = `http://localhost:${actualPort}`;
      activeServer = server;
      activeUrl = url;

      resolve({
        url,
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
