/**
 * Identity of a text stored under a key the caller did not choose (patterns,
 * org memories): two texts are the same only when they are identical after
 * Unicode and whitespace normalisation. Similarity never makes them the same.
 *
 * @module v1/cli/memory/text-identity
 */

import * as crypto from 'node:crypto';

export function normalizeText(text: string): string {
  return text.normalize('NFC').replace(/\s+/g, ' ').trim();
}

export function textIdentity(text: string): string {
  return crypto.createHash('sha256').update(normalizeText(text)).digest('hex').slice(0, 32);
}
