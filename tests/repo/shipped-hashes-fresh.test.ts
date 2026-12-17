/**
 * #928: a stale .claude/helpers/shipped-hashes.json used to be caught only by
 * the CLI's prepublishOnly, after the release tag was pushed. Running the
 * generator's --check here fails the Tests workflow on the push or PR instead.
 */

import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const ROOT = resolve(__dirname, '../..');
const SCRIPTS = ['generate-shipped-helper-hashes.mjs', 'shipped-asset-hashes.mjs'];

const check = (root: string) =>
  spawnSync('node', [join(root, 'scripts/generate-shipped-helper-hashes.mjs'), '--check'], {
    cwd: root,
    encoding: 'utf8',
  });

describe('shipped helper hashes (#928)', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it('lists the current content of every helper in this checkout', () => {
    const r = check(ROOT);
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
  });

  it('fails when a helper changed and the hash file was not regenerated', () => {
    const root = mkdtempSync(join(tmpdir(), 'shipped-hashes-'));
    dirs.push(root);
    mkdirSync(join(root, 'scripts'));
    for (const s of SCRIPTS) copyFileSync(join(ROOT, 'scripts', s), join(root, 'scripts', s));
    mkdirSync(join(root, '.claude/helpers'), { recursive: true });
    writeFileSync(join(root, '.claude/helpers/a.cjs'), 'one\n');
    writeFileSync(join(root, '.claude/helpers/shipped-hashes.json'), '{}\n');
    spawnSync('git', ['init', '-q'], { cwd: root });

    const stale = check(root);
    expect(stale.status).toBe(1);
    expect(stale.stderr).toContain('a.cjs');
  });
});
