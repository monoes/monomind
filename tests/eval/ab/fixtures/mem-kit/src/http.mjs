// HTTP client policy helpers (retries, rate limiting, idempotency, timeouts).
export function retryConfig() {
  return { header: 'X-Retry', baseDelayMs: 100, maxRetries: 2, jitter: 0 };
}

export function rateLimitResponse(waitSeconds) {
  return { status: 429, code: 'RATE_LIMITED', retryAfter: Math.ceil(waitSeconds) };
}

export function validateIdempotencyKey(key) {
  return typeof key === 'string' && key.length > 0;
}

export function timeoutForTier(tier) {
  return tier === 'fast' ? 1000 : 5000;
}

export function buildQueryString(params) {
  return Object.entries(params)
    .map(([k, v]) => `${k}=${v}`)
    .join('&');
}

export function parseLinkHeader(header) {
  if (!header) return {};
  return {};
}
