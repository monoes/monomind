/**
 * Recognising helper files monomind shipped (#911). A helper the user wrote or
 * edited is never replaced: an installed one is monomind's only when the init
 * manifest records its content (file-guard.ts), or when some release shipped
 * it, which this answers. The session-start hook applies the same rule in
 * `.claude/helpers/utils/helper-ownership.cjs`. Agents, commands and skills
 * have the same list (shipped-asset-hashes-data.ts).
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { contentHash } from './retired-files.js';
import { findSourceHelpersDir, SHIPPED_HASHES_FILE } from './shared.js';
import { SHIPPED_ASSET_HASHES } from './shipped-asset-hashes-data.js';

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

/** A skill is also installed under the Gemini and shared-root mirrors. */
const ASSET_PATH =
  /^(?:\.claude\/((?:agents|commands|skills)\/.+)|\.(?:gemini|agents)\/(skills\/.+))$/;

let assets: Map<string, string[]> | undefined;

/** Did some release ship exactly this content at the project-relative `rel`
 *  (an agent, command or skill file)? */
export function isShippedAsset(rel: string, content: Buffer): boolean {
  const match = ASSET_PATH.exec(rel);
  if (!match) return false;
  assets ??= new Map(
    SHIPPED_ASSET_HASHES.split('\n').map((line) => {
      const [name, ...hashes] = line.split(' ');
      return [name, hashes];
    }),
  );
  return (
    assets.get(match[1] ?? match[2])?.includes(contentHash(content.toString('utf-8'))) ?? false
  );
}
