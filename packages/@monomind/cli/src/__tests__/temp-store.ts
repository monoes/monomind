import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
import { join } from 'node:path';

import { bridgeGetDbPath, projectDataDir } from '../memory/memory-bridge-paths.js';

/**
 * A fresh directory the memory bridge accepts as a custom `dbPath`, outside the
 * repository (#909). The bridge only takes paths inside the project, its data
 * directory or the global brain; the data directory is under the test HOME,
 * which lives in the OS temp dir (tests/setup/isolated-home.global.ts).
 */
export function tempStoreDir(prefix: string): string {
  mkdirSync(projectDataDir(), { recursive: true });
  const dir = realpathSync(mkdtempSync(join(projectDataDir(), prefix)));
  // A rejected path is silently replaced by the default store: fail instead.
  if (bridgeGetDbPath(dir) !== dir) throw new Error(`the memory bridge does not accept ${dir}`);
  return dir;
}
