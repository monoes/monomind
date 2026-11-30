import { randomUUID } from 'node:crypto';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let privateDir: Promise<string> | undefined;

/** Per-process directory under the system temp dir, created 0700 by mkdtemp. */
function getPrivateDir(): Promise<string> {
  privateDir ??= mkdtemp(join(tmpdir(), 'monomind-')).catch((err) => {
    privateDir = undefined;
    throw err;
  });
  return privateDir;
}

async function writePrivate(
  prefix: string,
  ext: string,
  data: string | Uint8Array,
): Promise<string> {
  const path = join(await getPrivateDir(), `${prefix}-${randomUUID()}${ext}`);
  await writeFile(path, data, { mode: 0o600, flag: 'wx' });
  return path;
}

/**
 * Write an artefact to `outputPath` when the caller gave one (unchanged
 * behaviour), otherwise to a new owner-only file in the private temp dir.
 * Returns the path written.
 */
export async function writeOutputFile(
  outputPath: string | undefined,
  prefix: string,
  ext: string,
  data: string | Uint8Array,
): Promise<string> {
  if (outputPath !== undefined) {
    await writeFile(outputPath, data);
    return outputPath;
  }
  try {
    return await writePrivate(prefix, ext, data);
  } catch (err) {
    // A temp cleaner may have removed the directory in a long-running process.
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    privateDir = undefined;
    return writePrivate(prefix, ext, data);
  }
}
