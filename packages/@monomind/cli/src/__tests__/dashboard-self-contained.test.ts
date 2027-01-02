/**
 * USE-17: Ship the dashboard's scripts with the package.
 * Verifies zero CDN links in UI and Monograph HTML sources, local GSAP serving,
 * safe JSON escaping in fallback Monograph HTML, and no added CSP headers.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { handleRoutesPages } from '../ui/server-routes-pages.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, '..', '..', '..', '..', '..');
const UI_DIR = join(__dirname, '../ui');

// Scripts only: the exported graph page still links its web fonts.
const CDN_PATTERN = /cdn\.|cdnjs\.|unpkg\./i;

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

  it('loads shipped GSAP locally and preserves org-chart GSAP animations', () => {
    const html = readFileSync(join(UI_DIR, 'dashboard.html'), 'utf-8');
    expect(html).toContain('<script src="/vendor/gsap.min.js"></script>');
    expect(html).toContain('gsap.fromTo(');
    expect(html).toContain('gsap.to(');
    expect(html).not.toMatch(/cdn\.jsdelivr\.net/i);
  });

  it('serves /vendor/gsap.min.js locally and marks it as an open static route', async () => {
    const { _isOpenRoute } = await import('../ui/server-auth.mjs');
    expect(_isOpenRoute('/vendor/gsap.min.js', 'GET')).toBe(true);
    let status = 0;
    let headers: Record<string, string> = {};
    let body = '';
    const handled = await handleRoutesPages(
      {
        method: 'GET',
        url: '/vendor/gsap.min.js',
        headers: { host: '127.0.0.1:4242' },
        socket: { remoteAddress: '127.0.0.1' },
      },
      {
        writeHead(s: number, h: Record<string, string> = {}) {
          status = s;
          headers = h;
        },
        end(chunk = '') {
          body += String(chunk);
        },
      },
      '/vendor/gsap.min.js',
      '',
      {
        __dirname: UI_DIR,
        dashboardAuthValue: 'test-token',
        tokenState: { path: '/example/tok' },
        projectDir: REPO_ROOT,
      },
    );
    expect(handled).toBe(true);
    expect(status).toBe(200);
    expect(headers['Content-Type']).toContain('javascript');
    expect(body).toContain('GSAP 3.');
  });

  it('uses inlined Sigma.js + Graphology and escapes < as \\u003c in fallback Monograph HTML', async () => {
    const src = readFileSync(join(UI_DIR, 'routes-monograph-html.mjs'), 'utf-8');
    expect(src).toContain('\\u003c');
    expect(src).toContain('new graphology.Graph()');
    expect(src).toContain('new Sigma(');
    expect(src).toContain('sigma.min.js');
    expect(src).toContain('graphology.umd.min.js');

    const { loadUiVendorScript } = await import('../ui/vendor-assets.mjs');
    const graphologyJs = loadUiVendorScript('graphology.umd.min.js');
    const sigmaJs = loadUiVendorScript('sigma.min.js');
    expect(graphologyJs).toContain('graphology');
    expect(sigmaJs).toContain('Sigma');

    const { createRequire } = await import('node:module');
    const { pkgRoot } = await import('../../../../../scripts/copy-vendor-assets.mjs');
    const cliReq = createRequire(join(REPO_ROOT, 'packages/@monomind/cli/package.json'));
    const graphologyRoot = pkgRoot(cliReq, 'graphology');
    expect(statSync(join(graphologyRoot, 'dist/graphology.umd.min.js')).isFile()).toBe(true);
  });

  it('does not claim HTML visualization needs a CDN or that monograph_serve uses Sigma.js', async () => {
    const { monographServeTool } = await import('../mcp-tools/monograph/visualize-tools.js');
    const src = readFileSync(join(__dirname, '../mcp-tools/monograph/visualize-tools.ts'), 'utf-8');
    expect(src).not.toMatch(/vis-network CDN|requires network access/i);
    expect(monographServeTool.description).not.toMatch(/Sigma\.js/i);
  });
});

describe('dashboard routes omit the added Content-Security-Policy header', () => {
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

  it('does not send Content-Security-Policy on GET / (200 or 401)', async () => {
    const unauth = mockRes();
    await handleRoutesPages(makeReq('/'), unauth.res, '/', '', {
      __dirname: UI_DIR,
      dashboardAuthValue: 'test-token',
      tokenState: { path: '/example/tok' },
      projectDir: REPO_ROOT,
    });
    expect(unauth.status).toBe(401);
    expect(unauth.headers['Content-Security-Policy']).toBeUndefined();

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
      tokenState: { path: '/example/tok' },
      projectDir: REPO_ROOT,
    });
    expect(handled).toBe(true);
    expect(m.status).toBe(200);
    expect(m.headers['Content-Security-Policy']).toBeUndefined();
  });

  it('does not send Content-Security-Policy on GET /v2 redirect', async () => {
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
      tokenState: { path: '/example/tok' },
      projectDir: REPO_ROOT,
    });
    expect(handled).toBe(true);
    expect(m.status).toBe(301);
    expect(m.headers['Content-Security-Policy']).toBeUndefined();
  });
});
