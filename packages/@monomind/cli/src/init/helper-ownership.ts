/**
 * Recognising helper files monomind shipped (#911). A helper the user wrote or
 * edited is never replaced: an installed one is monomind's only when the init
 * manifest records its content (file-guard.ts), or when some release shipped
 * it, which this answers. The session-start hook applies the same rule in
 * `.claude/helpers/utils/helper-ownership.cjs`.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { contentHash } from './retired-files.js';
import { findSourceHelpersDir, SHIPPED_HASHES_FILE } from './shared.js';

const HELPER_PATH = /^\.(?:claude|gemini)\/helpers\/(.+)$/;

/** Name inside the helper tree for a project-relative helper path, else null. */
export function helperName(rel: string): string | null {
  return HELPER_PATH.exec(rel)?.[1] ?? null;
}

let shipped: Record<string, string> | undefined;

/** The bundled list written by scripts/generate-shipped-helper-hashes.mjs. */
function shippedHashes(): Record<string, string> {
  if (!shipped) {
    const dir = findSourceHelpersDir();
    try {
      shipped = dir
        ? JSON.parse(fs.readFileSync(path.join(dir, SHIPPED_HASHES_FILE), 'utf-8'))
        : {};
    } catch {
      shipped = {}; // no list: only manifest-recorded files count as monomind's
    }
  }
  return shipped as Record<string, string>;
}

/** Did some release ship exactly this content (line endings aside) as `name`? */
export function isShippedHelper(name: string, content: Buffer): boolean {
  return (
    shippedHashes()
      [name]?.split(' ')
      .includes(contentHash(content.toString('utf-8'))) ?? false
  );
}
