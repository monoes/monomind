/**
 * USE-17: Ship the dashboard's scripts with the package.
 * Verifies zero CDN links in UI and Monograph HTML sources, no gsap references,
 * strict CSP headers on / and /v2, and safe JSON escaping in fallback Monograph HTML.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { handleRoutesPages } from '../ui/server-routes-pages.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, '..', '..', '..', '..', '..');
const UI_DIR = join(__dirname, '../ui');

const CDN_PATTERN = /cdn\.|cdnjs\.|unpkg\.|fonts\.googleapis/i;

function walkFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...walkFiles(full));
    else out.push(full);
  }
  return out;
}

describe('USE-17: dashboard and Monograph HTML have no external CDN assets', () => {
  it('has zero CDN hits across cli/src/ui, monograph/src/export/html.ts, and monograph/src/web', () => {
    const targets = [
      ...walkFiles(UI_DIR),
      join(REPO_ROOT, 'packages/@monomind/monograph/src/export/html.ts'),
      ...walkFiles(join(REPO_ROOT, 'packages/@monomind/monograph/src/web')),
    ];
    const hits: string[] = [];
    for (const file of targets) {
      const content = readFileSync(file, 'utf-8');
      if (CDN_PATTERN.test(content)) hits.push(file);
    }
    expect(hits).toEqual([]);
  });

  it('removes all gsap references from dashboard.html', () => {
    const html = readFileSync(join(UI_DIR, 'dashboard.html'), 'utf-8');
    expect(html).not.toMatch(/\bgsap\b/i);
  });

  it('escapes < as \\u003c in fallback Monograph HTML JSON embedding', () => {
    const src = readFileSync(join(UI_DIR, 'routes-monograph-html.mjs'), 'utf-8');
    expect(src).toContain('\\u003c');
  });
});

describe('USE-17: strict Content-Security-Policy on / and /v2', () => {
  function mockRes() {
    let status = 0;
    let headers: Record<string, string> = {};
    let body = '';
    return {
      res: {
        writeHead(s: number, h: Record<string, string> = {}) {
          status = s;
          headers = h;
        },
        end(chunk = '') {
          body += String(chunk);
        },
      },
      get status() {
        return status;
      },
      get headers() {
        return headers;
      },
      get body() {
        return body;
      },
    };
  }

  function makeReq(url: string) {
    return {
      method: 'GET',
      url,
      headers: { host: '127.0.0.1:4242', 'x-monomind-token': 'tok' },
      socket: { remoteAddress: '127.0.0.1' },
    };
  }

  it('sends strict CSP header on GET /', async () => {
    const { humanSessionCookie } = await import('../ui/human-auth.mjs');
    const cookie = humanSessionCookie().split(';')[0];
    const req = {
      ...makeReq('/'),
      headers: { host: '127.0.0.1:4242', cookie },
    };
    const m = mockRes();
    const handled = await handleRoutesPages(req, m.res, '/', '', {
      __dirname: UI_DIR,
      dashboardAuthValue: 'test-token',
      tokenState: { path: '/tmp/tok' },
      projectDir: REPO_ROOT,
    });
    expect(handled).toBe(true);
    expect(m.status).toBe(200);
    const csp = m.headers['Content-Security-Policy'];
    expect(csp).toBeDefined();
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("script-src 'self' 'unsafe-inline'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).not.toMatch(/https?:\/\//);
  });

  it('sends strict CSP header on GET /v2 redirect', async () => {
    const { humanSessionCookie } = await import('../ui/human-auth.mjs');
    const cookie = humanSessionCookie().split(';')[0];
    const req = {
      ...makeReq('/v2'),
      headers: { host: '127.0.0.1:4242', cookie },
    };
    const m = mockRes();
    const handled = await handleRoutesPages(req, m.res, '/v2', '', {
      __dirname: UI_DIR,
      dashboardAuthValue: 'test-token',
      tokenState: { path: '/tmp/tok' },
      projectDir: REPO_ROOT,
    });
    expect(handled).toBe(true);
    expect(m.status).toBe(301);
    const csp = m.headers['Content-Security-Policy'];
    expect(csp).toBeDefined();
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("script-src 'self' 'unsafe-inline'");
    expect(csp).toContain("object-src 'none'");
  });
});
