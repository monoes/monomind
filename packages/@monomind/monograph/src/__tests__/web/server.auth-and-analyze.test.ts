import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { serveMonograph } from '../../mcp-tools/serve.js';
import { closeDb, openDb } from '../../storage/db.js';
import { insertNode } from '../../storage/node-store.js';
import { TOKEN_COOKIE_NAME } from '../../web/auth.js';
import { startServer } from '../../web/server.js';

function rawHttpRequest(
  port: number,
  method: string,
  path: string,
  headers: Record<string, string>,
  body?: string,
): Promise<{ status: number; contentType: string; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, method, headers }, (res) => {
      let responseBody = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        responseBody += chunk;
      });
      res.on('end', () =>
        resolve({
          status: res.statusCode ?? 0,
          contentType: String(res.headers['content-type'] ?? ''),
          body: responseBody,
        }),
      );
    });
    req.on('error', reject);
    if (body !== undefined) {
      req.write(body);
    }
    req.end();
  });
}

function rawHttpGet(
  port: number,
  path: string,
  headers: Record<string, string>,
): Promise<{ status: number; body: string }> {
  return rawHttpRequest(port, 'GET', path, headers).then(({ status, body }) => ({ status, body }));
}

async function waitForJobTerminal(
  origin: string,
  token: string,
  jobId: string,
): Promise<{ status: string; payload?: { repoPath?: string } }> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const res = await fetch(`${origin}/api/jobs/${encodeURIComponent(jobId)}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const job = (await res.json()) as { status: string; payload?: { repoPath?: string } };
    if (job.status === 'done' || job.status === 'failed' || job.status === 'cancelled') {
      return job;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`Timed out waiting for job ${jobId}`);
}

describe('graph web server token authentication and analyze path checks', () => {
  let baseDir: string;
  let repoDir: string;
  let subDir: string;
  let siblingDir: string;
  let outsideDir: string;
  let db: ReturnType<typeof openDb>;
  let origin: string;
  let port: number;
  let token: string;
  let serverUrl: string;
  let stopServer: () => Promise<void>;

  beforeAll(async () => {
    baseDir = mkdtempSync(join(tmpdir(), 'monograph-web-auth-'));
    repoDir = join(baseDir, 'repo');
    subDir = join(repoDir, 'src', 'sub');
    siblingDir = join(baseDir, 'repo-sibling');
    outsideDir = join(baseDir, 'outside');

    mkdirSync(subDir, { recursive: true });
    mkdirSync(join(repoDir, '.monomind'), { recursive: true });
    mkdirSync(siblingDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });

    writeFileSync(join(repoDir, 'src', 'sample.ts'), 'export const sampleValue = 1;\n');
    writeFileSync(join(subDir, 'nested.ts'), 'export const nestedValue = 2;\n');
    writeFileSync(join(outsideDir, 'ext.ts'), 'export const externalValue = 3;\n');

    symlinkSync(outsideDir, join(repoDir, 'src', 'ext-link'));
    symlinkSync(subDir, join(repoDir, 'src', 'internal-link'));

    db = openDb(join(repoDir, '.monomind', 'monograph.db'));
    insertNode(db, {
      id: 'f1',
      label: 'File',
      name: 'sample.ts',
      normLabel: 'samplets',
      filePath: 'src/sample.ts',
      isExported: false,
    });

    const handle = await startServer({ port: 0, db, repoRoot: repoDir });
    serverUrl = handle.url;
    stopServer = handle.stop;

    const parsed = new URL(handle.url);
    origin = parsed.origin;
    port = Number(parsed.port);
    token = parsed.searchParams.get('token') ?? '';
  });

  afterAll(async () => {
    await stopServer();
    closeDb(db);
    rmSync(baseDir, { recursive: true, force: true });
  });

  it('returns the active tokenized URL from serveMonograph', async () => {
    const first = await serveMonograph({ port: 0, open: false, db, repoRoot: repoDir });
    expect(first.status).toBe('already_running');
    expect(first.url).toBe(serverUrl);
  });

  it('returns a URL carrying a random token per server start', async () => {
    const parsed = new URL(serverUrl);
    expect(parsed.origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(parsed.pathname).toBe('/');
    expect(parsed.searchParams.get('token')).toBe(token);
    expect(token).toMatch(/^[0-9a-f]{64}$/);

    const second = await startServer({ port: 0, db, repoRoot: repoDir });
    try {
      const secondToken = new URL(second.url).searchParams.get('token');
      expect(secondToken).toMatch(/^[0-9a-f]{64}$/);
      expect(secondToken).not.toBe(token);
      expect(second.token).toBe(secondToken);
    } finally {
      await second.stop();
    }
  });

  it('refuses requests without a valid token across UI and API routes', async () => {
    const getPaths = [
      '/',
      '/index.html',
      '/vendor/graphology.umd.min.js',
      '/api/graph',
      '/api/stats',
      '/api/search?q=sample',
      '/api/nodes/f1',
      '/api/file?path=src/sample.ts',
      '/api/grep?q=sample',
      '/api/clusters',
      '/api/processes',
      '/api/info',
      '/api/jobs/nonexistent',
    ];

    for (const path of getPaths) {
      const res = await fetch(`${origin}${path}`, { redirect: 'manual' });
      expect(res.status, `GET ${path} should require auth`).toBe(401);
    }

    const postRes = await fetch(`${origin}/api/analyze`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ repoPath: '.' }),
    });
    expect(postRes.status).toBe(401);

    const delRes = await fetch(`${origin}/api/jobs/nonexistent`, { method: 'DELETE' });
    expect(delRes.status).toBe(401);

    const badBearer = await fetch(`${origin}/api/stats`, {
      headers: { Authorization: 'Bearer invalid-token' },
    });
    expect(badBearer.status).toBe(401);

    const badCookie = await fetch(`${origin}/api/stats`, {
      headers: { Cookie: `${TOKEN_COOKIE_NAME}_${port}=wrong` },
    });
    expect(badCookie.status).toBe(401);

    const queryOnApi = await fetch(`${origin}/api/stats?token=${encodeURIComponent(token)}`);
    expect(queryOnApi.status).toBe(401);
  });

  it('keeps the Host header check even when a valid Bearer token is provided', async () => {
    const res = await rawHttpGet(port, '/api/stats', {
      Host: 'evil.example:7374',
      Authorization: `Bearer ${token}`,
    });
    expect(res.status).toBe(403);
  });

  it('exchanges ?token= on GET / and /index.html for an HttpOnly SameSite=Strict cookie via a 200 refresh page', async () => {
    const invalidRes = await fetch(`${origin}/?token=wrong`, { redirect: 'manual' });
    expect(invalidRes.status).toBe(401);
    expect(invalidRes.headers.get('set-cookie')).toBeNull();

    const entryRes = await fetch(serverUrl, { redirect: 'manual' });
    expect(entryRes.status).toBe(200);
    expect(entryRes.headers.get('location')).toBeNull();
    expect(entryRes.headers.get('cache-control')).toContain('no-store');
    expect(entryRes.headers.get('referrer-policy')).toBe('no-referrer');
    expect(entryRes.headers.get('content-type')).toContain('text/html');

    const setCookie = entryRes.headers.get('set-cookie') ?? '';
    expect(setCookie).toContain(`monograph_token_${port}=${token}`);
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Strict');
    expect(setCookie).toContain('Path=/');

    const entryHtml = await entryRes.text();
    expect(entryHtml).toContain('<meta name="referrer" content="no-referrer">');
    expect(entryHtml).toContain('<meta http-equiv="refresh" content="0;url=/">');
    expect(entryHtml).not.toContain(token);

    const cookiePair = setCookie.split(';')[0]!;
    const pageRes = await fetch(`${origin}/`, { headers: { Cookie: cookiePair } });
    expect(pageRes.status).toBe(200);
    expect(await pageRes.text()).toContain('<!DOCTYPE html>');

    const apiRes = await fetch(`${origin}/api/stats`, { headers: { Cookie: cookiePair } });
    expect(apiRes.status).toBe(200);

    const indexEntry = await fetch(`${origin}/index.html?token=${encodeURIComponent(token)}`, {
      redirect: 'manual',
    });
    expect(indexEntry.status).toBe(200);
    expect(indexEntry.headers.get('location')).toBeNull();
    expect(indexEntry.headers.get('cache-control')).toContain('no-store');
    expect(indexEntry.headers.get('referrer-policy')).toBe('no-referrer');
    const indexHtml = await indexEntry.text();
    expect(indexHtml).toContain('<meta name="referrer" content="no-referrer">');
    expect(indexHtml).toContain('<meta http-equiv="refresh" content="0;url=/index.html">');
    expect(indexHtml).not.toContain(token);
  });

  it('accepts Authorization: Bearer for API requests', async () => {
    const statsRes = await fetch(`${origin}/api/stats`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(statsRes.status).toBe(200);

    const fileRes = await fetch(`${origin}/api/file?path=${encodeURIComponent('src/sample.ts')}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(fileRes.status).toBe(200);
  });

  it('rejects POST /api/analyze for paths outside the served repository root or non-directories', async () => {
    const authHeaders = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    };

    const cases: Array<{ label: string; repoPath: unknown; expectedStatus: number }> = [
      { label: 'missing repoPath', repoPath: undefined, expectedStatus: 400 },
      { label: 'empty repoPath', repoPath: '   ', expectedStatus: 400 },
      { label: 'null byte in repoPath', repoPath: 'src\0', expectedStatus: 400 },
      { label: 'absolute outside path', repoPath: outsideDir, expectedStatus: 403 },
      { label: 'relative parent traversal', repoPath: '../outside', expectedStatus: 403 },
      { label: 'sibling directory prefix', repoPath: siblingDir, expectedStatus: 403 },
      { label: 'relative sibling directory', repoPath: '../repo-sibling', expectedStatus: 403 },
      { label: 'symlink pointing outside repo', repoPath: 'src/ext-link', expectedStatus: 403 },
      {
        label: 'missing path under external symlink',
        repoPath: 'src/ext-link/missing-sub',
        expectedStatus: 403,
      },
      { label: 'missing path outside repo', repoPath: '../does-not-exist', expectedStatus: 403 },
      { label: 'missing path inside repo', repoPath: 'src/does-not-exist', expectedStatus: 404 },
      { label: 'regular file inside repo', repoPath: 'src/sample.ts', expectedStatus: 400 },
    ];

    for (const c of cases) {
      const res = await fetch(`${origin}/api/analyze`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify(c.repoPath === undefined ? {} : { repoPath: c.repoPath }),
      });
      expect(res.status, `POST /api/analyze (${c.label})`).toBe(c.expectedStatus);
    }
  });

  it('accepts POST /api/analyze for the served repository root and folders inside it', async () => {
    const authHeaders = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    };

    const realRepo = realpathSync(repoDir);
    const realSub = realpathSync(subDir);

    const allowedInputs: Array<{ repoPath: string; expectedReal: string }> = [
      { repoPath: '.', expectedReal: realRepo },
      { repoPath: repoDir, expectedReal: realRepo },
      { repoPath: 'src/sub', expectedReal: realSub },
      { repoPath: 'src/internal-link', expectedReal: realSub },
    ];

    for (const entry of allowedInputs) {
      const res = await fetch(`${origin}/api/analyze`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ repoPath: entry.repoPath, codeOnly: true }),
      });
      expect(res.status, `POST /api/analyze (${entry.repoPath})`).toBe(202);
      const body = (await res.json()) as { jobId: string };
      expect(body.jobId).toBeTruthy();

      const job = await waitForJobTerminal(origin, token, body.jobId);
      expect(job.payload?.repoPath).toBe(entry.expectedReal);
    }
  });

  it('validates Host and token before parsing JSON bodies and omits stack traces and paths from errors', async () => {
    const badJson = '{';

    const unauthMalformed = await rawHttpRequest(
      port,
      'POST',
      '/api/analyze',
      {
        Host: `localhost:${port}`,
        'Content-Type': 'application/json',
        'Content-Length': String(Buffer.byteLength(badJson)),
      },
      badJson,
    );
    expect(unauthMalformed.status).toBe(401);
    expect(unauthMalformed.contentType).toContain('application/json');
    expect(unauthMalformed.body).not.toContain('SyntaxError');
    expect(unauthMalformed.body).not.toContain('node_modules');
    expect(unauthMalformed.body).not.toContain(process.cwd());

    const badHostMalformed = await rawHttpRequest(
      port,
      'POST',
      '/api/analyze',
      {
        Host: `evil.example:${port}`,
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'Content-Length': String(Buffer.byteLength(badJson)),
      },
      badJson,
    );
    expect(badHostMalformed.status).toBe(403);
    expect(badHostMalformed.contentType).toContain('application/json');
    expect(badHostMalformed.body).not.toContain('SyntaxError');
    expect(badHostMalformed.body).not.toContain('node_modules');

    const authMalformed = await rawHttpRequest(
      port,
      'POST',
      '/api/analyze',
      {
        Host: `localhost:${port}`,
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'Content-Length': String(Buffer.byteLength(badJson)),
      },
      badJson,
    );
    expect(authMalformed.status).toBe(400);
    expect(authMalformed.contentType).toContain('application/json');
    expect(JSON.parse(authMalformed.body)).toEqual({ error: 'Bad request' });
    expect(authMalformed.body).not.toContain('SyntaxError');
    expect(authMalformed.body).not.toContain(' at ');
    expect(authMalformed.body).not.toContain('node_modules');
    expect(authMalformed.body).not.toContain(process.cwd());

    const brokenDbPath = join(baseDir, 'broken.db');
    const brokenDb = openDb(brokenDbPath);
    const brokenServer = await startServer({ port: 0, db: brokenDb, repoRoot: repoDir });
    try {
      closeDb(brokenDb);
      const brokenOrigin = new URL(brokenServer.url).origin;
      const errRes = await fetch(`${brokenOrigin}/api/clusters`, {
        headers: { Authorization: `Bearer ${brokenServer.token}` },
      });
      expect(errRes.status).toBe(500);
      const errText = await errRes.text();
      expect(JSON.parse(errText)).toEqual({ error: 'Internal server error' });
      expect(errText).not.toContain(brokenDbPath);
      expect(errText).not.toContain(' at ');
    } finally {
      await brokenServer.stop();
    }
  });

  it('scopes the session cookie name to each server port so concurrent servers stay authenticated', async () => {
    const second = await startServer({ port: 0, db, repoRoot: repoDir });
    try {
      const parsedB = new URL(second.url);
      const originB = parsedB.origin;
      const portB = Number(parsedB.port);
      expect(portB).not.toBe(port);

      // Single host-wide cookie jar keyed by cookie name, matching browser storage for localhost.
      const jar = new Map<string, string>();
      const storeSetCookie = (header: string | null) => {
        expect(header).toBeTruthy();
        const pair = header!.split(';')[0]!;
        const eq = pair.indexOf('=');
        jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
      };
      const cookieHeader = () => [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');

      const resA = await fetch(serverUrl, { redirect: 'manual' });
      expect(resA.status).toBe(200);
      storeSetCookie(resA.headers.get('set-cookie'));

      const resB = await fetch(second.url, { redirect: 'manual' });
      expect(resB.status).toBe(200);
      storeSetCookie(resB.headers.get('set-cookie'));

      expect(jar.size).toBe(2);
      expect(jar.has(`monograph_token_${port}`)).toBe(true);
      expect(jar.has(`monograph_token_${portB}`)).toBe(true);

      const checkA = await fetch(`${origin}/api/stats`, {
        headers: { Cookie: cookieHeader() },
      });
      expect(checkA.status).toBe(200);

      const checkB = await fetch(`${originB}/api/stats`, {
        headers: { Cookie: cookieHeader() },
      });
      expect(checkB.status).toBe(200);

      const onlyBOnA = await fetch(`${origin}/api/stats`, {
        headers: { Cookie: `monograph_token_${portB}=${second.token}` },
      });
      expect(onlyBOnA.status).toBe(401);

      const onlyAOnB = await fetch(`${originB}/api/stats`, {
        headers: { Cookie: `monograph_token_${port}=${token}` },
      });
      expect(onlyAOnB.status).toBe(401);
    } finally {
      await second.stop();
    }
  });
});
