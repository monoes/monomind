/**
 * Remembers that a shipped directory was copied into the project and nothing
 * on either side has changed since, so the next run does not read every file
 * to learn that again (a re-run of `init` spent most of its copy time there).
 *
 * A stamp is the names, sizes and modification times of the files under the
 * source directory and under the copy, plus the release that wrote it. Any
 * edit, deletion or new file on either side changes it, and the directory is
 * then copied file by file as before.
 */

import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { VERSION } from '../index.js';
import { monomindDir } from '../utils/setup-dir.mjs';
import { atomicWriteFile } from './fs-helpers.js';

const FILE = 'copy-stamps.json';

function listing(dir: string, rel: string, into: string[]): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    into.push(`${rel}/?`);
    return;
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    const child = `${rel}/${entry.name}`;
    if (entry.isDirectory()) listing(path.join(dir, entry.name), child, into);
    else {
      try {
        const st = fs.statSync(path.join(dir, entry.name));
        into.push(`${child}:${st.size}:${Math.round(st.mtimeMs)}:${st.mode & 0o777}`);
      } catch {
        into.push(`${child}:?`);
      }
    }
  }
}

/** The stamp of `src` copied to `dest`; undefined when the source is missing. */
export function copyStamp(src: string, dest: string): string | undefined {
  if (!fs.existsSync(src)) return undefined;
  const lines: string[] = [VERSION];
  listing(src, 's', lines);
  lines.push('--');
  listing(dest, 'd', lines);
  return createHash('sha1').update(lines.join('\n')).digest('hex');
}

export class CopyStamps {
  private readonly file: string;
  private stamps: Record<string, string> | null = null;
  private dirty = false;
  /** Copies finished this run, stamped at `flush` once later writers are done. */
  private readonly pending = new Map<string, { src: string; dest: string }>();

  constructor(targetDir: string) {
    this.file = path.join(monomindDir(targetDir), FILE);
  }

  private load(): Record<string, string> {
    if (this.stamps) return this.stamps;
    this.stamps = {};
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (parsed && typeof parsed === 'object' && parsed.version === VERSION) {
        for (const [key, value] of Object.entries(parsed.dirs ?? {})) {
          if (typeof value === 'string') this.stamps[key] = value;
        }
      }
    } catch {
      /* none yet, or unreadable: every directory is copied */
    }
    return this.stamps;
  }

  /** Whether `key`'s directory is exactly as the last complete copy left it. */
  matches(key: string, src: string, dest: string): boolean {
    const stored = this.load()[key];
    return stored !== undefined && stored === copyStamp(src, dest);
  }

  /** Stamp the directory at `flush`, after a copy that left nothing kept. The
   *  stamp is taken then, not now: adapters rewrite some copied files first. */
  remember(key: string, src: string, dest: string): void {
    this.pending.set(key, { src, dest });
  }

  forget(key: string): void {
    this.pending.delete(key);
    if (this.load()[key] === undefined) return;
    delete this.load()[key];
    this.dirty = true;
  }

  flush(): void {
    for (const [key, { src, dest }] of this.pending) {
      const stamp = copyStamp(src, dest);
      if (stamp === undefined || this.load()[key] === stamp) continue;
      this.load()[key] = stamp;
      this.dirty = true;
    }
    this.pending.clear();
    if (!this.dirty) return;
    this.dirty = false;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      atomicWriteFile(this.file, `${JSON.stringify({ version: VERSION, dirs: this.load() })}\n`);
    } catch {
      /* a missing stamp only costs the next run a full copy */
    }
  }
}
