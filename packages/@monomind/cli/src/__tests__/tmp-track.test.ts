import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync as rawMkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { cleanupTrackedDirs, mkdtempSync } from './tmp-track.js';

describe('tracked mkdtempSync', () => {
  it('makes a real directory under TMPDIR', () => {
    const d = mkdtempSync(join(tmpdir(), 'track-'));
    expect(existsSync(d)).toBe(true);
    expect(d.startsWith(tmpdir())).toBe(true);
  });

  it('restores write permission and removes tracked directories that were chmod read-only', () => {
    const d = mkdtempSync(join(tmpdir(), 'pilot-revise-ro-'));
    const nested = join(d, 'inputs', 'dev-feature-qa-revise', 'workspace');
    mkdirSync(nested, { recursive: true });
    const file = join(nested, 'README.md');
    writeFileSync(file, 'readonly fixture\n');
    chmodSync(file, 0o444);
    chmodSync(nested, 0o555);
    chmodSync(join(d, 'inputs', 'dev-feature-qa-revise'), 0o555);
    chmodSync(join(d, 'inputs'), 0o555);

    cleanupTrackedDirs();
    expect(existsSync(d)).toBe(false);
  });

  it('does not chmod a hardlinked file outside the tracked temp directory', () => {
    if (process.platform === 'win32') return;
    const outsideDir = rawMkdtempSync(join(tmpdir(), 'track-outside-'));
    const outsideFile = join(outsideDir, 'outside.txt');
    writeFileSync(outsideFile, 'readonly\n');
    chmodSync(outsideFile, 0o444);

    const d = mkdtempSync(join(tmpdir(), 'track-inside-'));
    const roSub = join(d, 'ro');
    mkdirSync(roSub, { recursive: true });
    linkSync(outsideFile, join(roSub, 'linked.txt'));
    chmodSync(roSub, 0o500);

    try {
      cleanupTrackedDirs();
      expect(existsSync(d)).toBe(false);
      expect(statSync(outsideFile).mode & 0o777).toBe(0o444);
    } finally {
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });
});
