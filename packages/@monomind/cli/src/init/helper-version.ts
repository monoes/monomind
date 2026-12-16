/**
 * Which monomind release wrote a project's helpers, so an older install does
 * not replace them with its own. Kept in its own file: an older release
 * rewrites the init manifest without fields it does not know. The
 * session-start refresh applies the same rule in
 * `.claude/helpers/utils/helper-ownership.cjs`.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { VERSION } from '../index.js';
import { monomindDir } from '../utils/setup-dir.mjs';
import { atomicWriteFile } from './fs-helpers.js';

export const HELPERS_VERSION_REL = '.monomind/helpers-version.json';

/** Numeric x.y.z order; a prerelease sorts before its release. */
export function compareReleases(a: string, b: string): number {
  const parse = (v: string) => {
    const [core, pre = ''] = v.split(/-(.*)/);
    return { n: core.split('.').map(Number), pre };
  };
  const x = parse(a);
  const y = parse(b);
  for (let i = 0; i < 3; i++) {
    const d = (x.n[i] || 0) - (y.n[i] || 0);
    if (d !== 0) return d;
  }
  if (x.pre === y.pre) return 0;
  if (!x.pre || !y.pre) return x.pre ? -1 : 1;
  return x.pre < y.pre ? -1 : 1;
}

export function readHelpersVersion(targetDir: string): string | undefined {
  try {
    const file = path.join(monomindDir(targetDir), 'helpers-version.json');
    const { version } = JSON.parse(fs.readFileSync(file, 'utf-8'));
    return typeof version === 'string' && /^\d+\.\d+\.\d+/.test(version) ? version : undefined;
  } catch {
    return undefined;
  }
}

/** The recorded version when it is newer than this install, else undefined. */
export function newerHelpersVersion(targetDir: string): string | undefined {
  const recorded = readHelpersVersion(targetDir);
  return recorded && compareReleases(recorded, VERSION) > 0 ? recorded : undefined;
}

/** Record that this install wrote the helpers. `replace` (`init --force`)
 *  also lowers a newer record. */
export function recordHelpersVersion(targetDir: string, replace = false): void {
  if (!replace && newerHelpersVersion(targetDir)) return;
  if (readHelpersVersion(targetDir) === VERSION) return;
  try {
    const file = path.join(monomindDir(targetDir), 'helpers-version.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    atomicWriteFile(file, `${JSON.stringify({ version: VERSION })}\n`);
  } catch {
    // Non-fatal: without the record the helpers are refreshed as before.
  }
}

export function olderInstallWarning(recorded: string): string {
  return (
    `.claude/helpers: written by monomind ${recorded}, and this install is the older ${VERSION}; ` +
    'left as they are. Update this install (`npm install -g monomind@latest`), ' +
    'or replace them on purpose with `monomind init --force`.'
  );
}
