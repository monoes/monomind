/**
 * Two-step confirmation gate for `knowledge_remove` with `purge: true` over
 * the HTTP/WebSocket MCP transport.
 *
 * The first request deletes nothing and returns a one-time confirmation code
 * held in server memory, bound to the resolved document path, scope, and
 * project root, valid for five minutes. A second identical call carrying that
 * code in `confirm` consumes it and lets the purge proceed. A wrong, expired,
 * reused, or foreign code deletes nothing and returns a fresh code.
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import * as path from 'node:path';
import { getProjectRoot } from './memory/memory-bridge.js';
import { getProjectCwd } from './utils/paths.js';

export const HTTP_PURGE_CONFIRM_TTL_MS = 5 * 60 * 1000;
export const HTTP_PURGE_MAX_PATH_LENGTH = 4096;
export const HTTP_PURGE_MAX_PENDING = 256;

interface PendingPurgeConfirmation {
  code: string;
  bindingHash: Buffer;
  expiresAt: number;
}

export interface HttpPurgeGateResult {
  content: Array<{ type: 'text'; text: string }>;
  isError: boolean;
}

export interface HttpPurgeConfirmationGate {
  check(input: Record<string, unknown>): HttpPurgeGateResult | null;
}

function constantTimeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

/** Fixed-size digest binding a confirmation code to (docPath, scope, project). */
export function hashPurgeBinding(docPath: string, scope: string, project: string): Buffer {
  return createHash('sha256')
    .update(JSON.stringify([docPath, scope, project]), 'utf8')
    .digest();
}

/**
 * Create an in-memory confirmation store for one HTTP/WebSocket MCP server
 * instance. Returns `null` when a call may proceed, or a `requiresConfirmation`
 * tool result carrying a fresh one-time code.
 */
export function createHttpPurgeConfirmationGate(
  opts: { ttlMs?: number; maxEntries?: number; now?: () => number } = {},
): HttpPurgeConfirmationGate {
  const ttlMs = opts.ttlMs ?? HTTP_PURGE_CONFIRM_TTL_MS;
  const maxEntries = Math.min(
    Math.max(1, opts.maxEntries ?? HTTP_PURGE_MAX_PENDING),
    HTTP_PURGE_MAX_PENDING,
  );
  const clock = opts.now ?? (() => Date.now());
  const pending = new Map<string, PendingPurgeConfirmation>();

  const pruneExpired = (now: number): void => {
    for (const [code, entry] of pending.entries()) {
      if (entry.expiresAt <= now) pending.delete(code);
    }
  };

  const issue = (
    bindingHash: Buffer,
    displayPath: string,
    scope: string,
    now: number,
    hadCode: boolean,
  ): HttpPurgeGateResult => {
    while (pending.size >= maxEntries) {
      const oldest = pending.keys().next().value;
      if (oldest === undefined) break;
      pending.delete(oldest);
    }
    const code = randomBytes(16).toString('hex');
    const expiresAt = now + ttlMs;
    pending.set(code, { code, bindingHash, expiresAt });
    const expiresInSeconds = Math.max(1, Math.round(ttlMs / 1000));
    const message = hadCode
      ? `The provided confirmation code is invalid, expired, already used, or bound to a different document, scope, or project. Nothing was deleted. Repeat the exact same knowledge_remove call with confirm: "${code}" within 5 minutes to purge "${displayPath}" (scope "${scope}").`
      : `Permanent purge of "${displayPath}" (scope "${scope}") requires confirmation. Nothing was deleted. Repeat the exact same knowledge_remove call with confirm: "${code}" within 5 minutes to delete and compact it. This code is one-time and bound to this document, scope, and project.`;
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            success: false,
            requiresConfirmation: true,
            confirm: code,
            expiresAt: new Date(expiresAt).toISOString(),
            expiresInSeconds,
            message,
          }),
        },
      ],
      isError: true,
    };
  };

  return {
    check(input: Record<string, unknown>): HttpPurgeGateResult | null {
      // Non-purge calls proceed directly; global purge is refused by the tool itself.
      if (input.purge !== true || input.global === true) return null;

      const rawPath = typeof input.path === 'string' ? input.path : '';
      if (rawPath.length > HTTP_PURGE_MAX_PATH_LENGTH) {
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                success: false,
                error: `Path exceeds maximum allowed length of ${HTTP_PURGE_MAX_PATH_LENGTH} characters.`,
              }),
            },
          ],
          isError: true,
        };
      }

      const now = clock();
      pruneExpired(now);

      const scope =
        typeof input.scope === 'string' && input.scope.trim() ? input.scope.trim() : 'shared';
      const project = path.resolve(getProjectRoot());
      const docPath = rawPath ? path.resolve(getProjectCwd(), rawPath) : '';
      const bindingHash = hashPurgeBinding(docPath, scope, project);

      const provided =
        typeof input.confirm === 'string' && input.confirm.trim()
          ? input.confirm.trim()
          : undefined;
      if (provided) {
        for (const [code, entry] of pending.entries()) {
          if (
            constantTimeEquals(code, provided) &&
            entry.expiresAt > now &&
            timingSafeEqual(entry.bindingHash, bindingHash)
          ) {
            pending.delete(code);
            return null;
          }
        }
      }

      return issue(bindingHash, rawPath || docPath, scope, now, provided !== undefined);
    },
  };
}
