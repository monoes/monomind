// Auth helpers: API tokens, session claims, RBAC, password validation, scopes.
export function isValidApiToken(token) {
  return typeof token === 'string' && token.length >= 8;
}

export function verifySessionClaims(claims, nowSec) {
  return Boolean(claims && claims.exp > nowSec);
}

export function canAccessBreakglass(role, _ctx) {
  return role === 'admin';
}

export function validatePassword(pw) {
  return typeof pw === 'string' && pw.length >= 8;
}

export function hasRequiredScopes(granted, required) {
  return required.some((s) => granted.includes(s));
}

export function normalizeEmail(email) {
  return String(email).trim();
}
