import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { RequestHandler } from 'express';

export const TOKEN_COOKIE_NAME = 'monograph_token';
export const LAUNCH_CODE_TTL_MS = 60_000;

export interface LaunchCodeStore {
  issue: () => string;
  consume: (candidate: string) => boolean;
}

export function getTokenCookieName(port?: number): string {
  return typeof port === 'number' && Number.isInteger(port) && port > 0
    ? `${TOKEN_COOKIE_NAME}_${port}`
    : TOKEN_COOKIE_NAME;
}

export function generateAccessToken(): string {
  return randomBytes(32).toString('hex');
}

export function tokensMatch(candidate: string, expected: string): boolean {
  const candidateDigest = createHash('sha256').update(candidate, 'utf8').digest();
  const expectedDigest = createHash('sha256').update(expected, 'utf8').digest();
  return timingSafeEqual(candidateDigest, expectedDigest);
}

/**
 * In-memory store for single-use browser launch codes.
 * Each code is random hex, expires after ttlMs (default 60 seconds), and is
 * removed on first successful consumption.
 */
export function createLaunchCodeStore(options?: {
  ttlMs?: number;
  now?: () => number;
}): LaunchCodeStore {
  const ttlMs = options?.ttlMs ?? LAUNCH_CODE_TTL_MS;
  const now = options?.now ?? (() => Date.now());
  const codes = new Map<string, number>();

  const prune = (currentMs: number): void => {
    for (const [code, expiresAt] of codes) {
      if (expiresAt <= currentMs) {
        codes.delete(code);
      }
    }
  };

  return {
    issue(): string {
      const currentMs = now();
      prune(currentMs);
      const code = generateAccessToken();
      codes.set(code, currentMs + ttlMs);
      return code;
    },
    consume(candidate: string): boolean {
      if (!candidate) return false;
      const currentMs = now();
      let matched: string | null = null;
      for (const [code, expiresAt] of codes) {
        if (expiresAt <= currentMs) {
          codes.delete(code);
          continue;
        }
        if (tokensMatch(candidate, code)) {
          matched = code;
        }
      }
      if (matched === null) return false;
      codes.delete(matched);
      return true;
    },
  };
}

function escapeHtmlAttr(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

function escapeScriptString(value: string): string {
  return JSON.stringify(value)
    .replaceAll('<', '\\u003c')
    .replaceAll('>', '\\u003e')
    .replaceAll('&', '\\u0026')
    .replaceAll('\u2028', '\\u2028')
    .replaceAll('\u2029', '\\u2029');
}

function buildRefreshHtml(targetPath: string): string {
  const attrTarget = escapeHtmlAttr(targetPath);
  const jsTarget = escapeScriptString(targetPath);
  return [
    '<!DOCTYPE html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="referrer" content="no-referrer">',
    `<meta http-equiv="refresh" content="0;url=${attrTarget}">`,
    '<title>Monograph</title>',
    `<script>window.location.replace(${jsTarget});</script>`,
    '</head>',
    `<body><p><a href="${attrTarget}">Continue to Monograph</a></p></body>`,
    '</html>',
    '',
  ].join('\n');
}

function extractBearerToken(header: string | string[] | undefined): string | null {
  if (typeof header !== 'string') return null;
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match ? match[1]! : null;
}

function hasMatchingCookie(
  header: string | string[] | undefined,
  cookieName: string,
  expected: string,
): boolean {
  if (typeof header !== 'string' || !header) return false;
  let matched = false;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const name = part.slice(0, eq).trim();
    if (name !== cookieName) continue;
    const value = part.slice(eq + 1).trim();
    if (tokensMatch(value, expected)) {
      matched = true;
    }
  }
  return matched;
}

/**
 * Middleware requiring a per-server access token on all routes.
 * Browser requests to `/` or `/index.html` carrying a valid `?token=` or
 * single-use `?code=` receive a port-scoped `HttpOnly; SameSite=Strict`
 * session cookie and a 200 HTML page that refreshes to the clean URL with
 * `no-store` and `no-referrer`. API clients may authenticate with
 * `Authorization: Bearer <token>`.
 */
export function createTokenAuthMiddleware(
  token: string,
  getPort?: () => number | undefined,
  launchCodes?: LaunchCodeStore,
): RequestHandler {
  return (req, res, next) => {
    const cookieName = getTokenCookieName(req.socket?.localPort ?? getPort?.());
    const isBrowserEntry = req.method === 'GET' && (req.path === '/' || req.path === '/index.html');
    const hasTokenParam = req.query.token !== undefined;
    const hasCodeParam = req.query.code !== undefined;

    if (isBrowserEntry && (hasTokenParam || hasCodeParam)) {
      let authorized = false;
      if (hasTokenParam && !hasCodeParam) {
        const supplied = typeof req.query.token === 'string' ? req.query.token : '';
        authorized = Boolean(supplied) && tokensMatch(supplied, token);
      } else if (hasCodeParam && !hasTokenParam) {
        const supplied = typeof req.query.code === 'string' ? req.query.code : '';
        authorized = Boolean(supplied) && Boolean(launchCodes?.consume(supplied));
      }

      if (!authorized) {
        res.setHeader('WWW-Authenticate', 'Bearer');
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }

      const queryIndex = req.originalUrl.indexOf('?');
      const params = new URLSearchParams(
        queryIndex >= 0 ? req.originalUrl.slice(queryIndex + 1) : '',
      );
      params.delete('token');
      params.delete('code');
      const qs = params.toString();
      const cleanTarget = qs ? `${req.path}?${qs}` : req.path;

      res.setHeader('Set-Cookie', `${cookieName}=${token}; HttpOnly; SameSite=Strict; Path=/`);
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Referrer-Policy', 'no-referrer');
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.status(200).send(buildRefreshHtml(cleanTarget));
      return;
    }

    const bearer = extractBearerToken(req.headers.authorization);
    const bearerOk = bearer !== null && tokensMatch(bearer, token);
    const cookieOk = hasMatchingCookie(req.headers.cookie, cookieName, token);

    if (!bearerOk && !cookieOk) {
      res.setHeader('WWW-Authenticate', 'Bearer');
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    next();
  };
}
