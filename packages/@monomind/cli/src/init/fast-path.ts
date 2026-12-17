/**
 * Second and later `init` runs over a folder this release already set up.
 *
 * "Set up" means the previous run got as far as recording the helpers version
 * (`.monomind/helpers-version.json`) and the provenance manifest, both for
 * this very release. A new release, `--force`, or a folder init never
 * finished is not set up: those take the full path.
 */

import { VERSION } from '../index.js';
import { readHelpersVersion } from './helper-version.js';
import { readInitManifest } from './init-manifest.js';
import type { InitOptions } from './types.js';

export function isAlreadySetUp(targetDir: string, options: Pick<InitOptions, 'force'>): boolean {
  if (options.force) return false;
  return readHelpersVersion(targetDir) === VERSION && readInitManifest(targetDir) !== null;
}

/**
 * Doctor checks of the machine, not the project: nothing init writes can
 * change them and none has a fix. A re-run skips them (the first run showed
 * them); `monomind doctor` still runs every one.
 */
export const MACHINE_ONLY_CHECKS: ReadonlySet<string> = new Set([
  'version',
  'node',
  'npm',
  'claude',
  'claude-runtime',
  'agent-runtimes',
  'disk',
  'api',
  'native',
  'mcp-running',
  'typescript',
]);
