// #911: no writer may replace a helper the user wrote or edited. A helper is
// monomind's to refresh when its content is what monomind recorded in the init
// manifest, or what some release shipped; anything else is kept, with the new
// version beside it as `<file>.monomind-new`.

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fixStaleHelpers } from '../commands/doctor-helpers-checks.js';
import { FileGuard } from '../init/file-guard.js';
import { readInitManifest, recordManifestHashes } from '../init/init-manifest.js';
import { findSourceHelpersDir } from '../init/shared.js';
import { DEFAULT_INIT_OPTIONS, detectPlatform, type InitResult } from '../init/types.js';
import { executeUpgrade } from '../init/upgrade.js';
import { writeGeminiFiles } from '../init/write-antigravity.js';
import { writeHelpers } from '../init/write-claude.js';

const SOURCE = findSourceHelpersDir() as string;
/** utils/system-pressure.cjs as an earlier release shipped it. */
const OLD_SHIPPED = readFileSync(
  join(
    dirname(fileURLToPath(import.meta.url)),
    'fixtures',
    'helpers',
    'system-pressure.07c27c98b.cjs.txt',
  ),
  'utf8',
);
const OLD = 'utils/system-pressure.cjs';
const MINE = '// my own helper\n';
const USER_FILES = ['statusline.cjs', 'handlers/gates-handler.cjs'];

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const bundled = (rel: string) => readFileSync(join(SOURCE, rel), 'utf8');

let dir: string;
const startCwd = process.cwd();

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mm-helper-owner-'));
  mkdirSync(join(dir, '.claude', 'helpers'), { recursive: true });
  process.chdir(dir);
});

afterEach(() => {
  process.chdir(startCwd);
  rmSync(dir, { recursive: true, force: true });
});

const path = (rel: string, tree = '.claude') => join(dir, tree, 'helpers', rel);
const read = (rel: string, tree = '.claude') => readFileSync(path(rel, tree), 'utf8');
function put(rel: string, content: string, tree = '.claude'): void {
  mkdirSync(dirname(path(rel, tree)), { recursive: true });
  writeFileSync(path(rel, tree), content);
}
/** Record `content` as what monomind left at `rel`. */
function record(rel: string, content: string, tree = '.claude'): void {
  recordManifestHashes(dir, 'files', {
    ...readInitManifest(dir)?.files,
    [`${tree}/helpers/${rel}`]: sha256(content),
  });
}
const recorded = (rel: string) => readInitManifest(dir)?.files?.[`.claude/helpers/${rel}`];

function expectKept(rel: string, content: string, tree = '.claude'): void {
  expect(read(rel, tree), `${tree} ${rel}`).toBe(content);
  expect(existsSync(`${path(rel, tree)}.monomind-new`), `${rel}.monomind-new`).toBe(true);
}

function freshResult(): InitResult {
  return {
    success: true,
    platform: detectPlatform(),
    created: { directories: [], files: [] },
    updated: [],
    skipped: [],
    removed: [],
    errors: [],
    summary: { skillsCount: 0, commandsCount: 0, agentsCount: 0, hooksEnabled: 0 },
  };
}

describe('doctor --fix leaves the user’s helpers alone (#911)', () => {
  it('keeps a helper the user wrote and writes the new version beside it', async () => {
    for (const rel of USER_FILES) put(rel, MINE);
    put('statusline.cjs', MINE, '.gemini');

    await fixStaleHelpers();

    for (const rel of USER_FILES) {
      expectKept(rel, MINE);
      expect(read(`${rel}.monomind-new`)).toBe(bundled(rel));
      expect(recorded(rel)).toBeUndefined();
    }
    expectKept('statusline.cjs', MINE, '.gemini');
  });

  it('keeps a helper monomind installed and the user then edited', async () => {
    put('hook-handler.cjs', MINE);
    record('hook-handler.cjs', '// what monomind installed\n');

    await fixStaleHelpers();

    expectKept('hook-handler.cjs', MINE);
  });

  it('refreshes an older release’s helper that has no recorded hash', async () => {
    put(OLD, OLD_SHIPPED);
    expect(OLD_SHIPPED).not.toBe(bundled(OLD));

    expect(await fixStaleHelpers()).toBe(true);

    expect(read(OLD)).toBe(bundled(OLD));
    expect(existsSync(`${path(OLD)}.monomind-new`)).toBe(false);
  });

  it('recognises a shipped helper checked out with CRLF line endings', async () => {
    put(OLD, OLD_SHIPPED.replace(/\n/g, '\r\n'));

    await fixStaleHelpers();

    expect(read(OLD)).toBe(bundled(OLD));
  });

  it('records what it writes, so the next release can refresh it again', async () => {
    put('hook-handler.cjs', '// installed by an older release\n');
    record('hook-handler.cjs', '// installed by an older release\n');

    expect(await fixStaleHelpers()).toBe(true);

    expect(read('hook-handler.cjs')).toBe(bundled('hook-handler.cjs'));
    expect(recorded('hook-handler.cjs')).toBe(sha256(bundled('hook-handler.cjs')));
    expect(recorded(OLD)).toBe(sha256(bundled(OLD))); // created because missing
  });

  it('under --if-missing writes only the helpers that are missing', async () => {
    put(OLD, OLD_SHIPPED);
    put('statusline.cjs', MINE);

    expect(await fixStaleHelpers({ keepExisting: true })).toBe(true);

    expect(read(OLD)).toBe(OLD_SHIPPED);
    expect(read('statusline.cjs')).toBe(MINE);
    expect(existsSync(`${path('statusline.cjs')}.monomind-new`)).toBe(false);
    expect(read('hook-handler.cjs')).toBe(bundled('hook-handler.cjs'));
  });

  it('survives the init run recording its own hashes afterwards', () => {
    const run = new FileGuard(dir, { replaceUnrecorded: false });
    const doctor = new FileGuard(dir, { replaceUnrecorded: false });
    doctor.write(path('hook-handler.cjs'), '// doctor wrote this\n');
    doctor.flush();

    run.finalize();

    expect(recorded('hook-handler.cjs')).toBe(sha256('// doctor wrote this\n'));
  });
});

describe('init upgrade and --force leave the user’s helpers alone (#911)', () => {
  it('upgrade keeps unrecorded user helpers and refreshes older shipped ones', async () => {
    writeFileSync(join(dir, '.claude', 'settings.json'), JSON.stringify({ hooks: {} }));
    for (const rel of USER_FILES) put(rel, MINE);
    put('statusline.cjs', MINE, '.gemini');
    put(OLD, OLD_SHIPPED);

    const result = await executeUpgrade(dir);

    expect(result.errors).toEqual([]);
    for (const rel of USER_FILES) expectKept(rel, MINE);
    expectKept('statusline.cjs', MINE, '.gemini');
    expect(result.kept).toContain('.claude/helpers/statusline.cjs');
    expect(result.updated).not.toContain('.claude/helpers/statusline.cjs');
    expect(result.created).not.toContain('.claude/helpers/statusline.cjs');
    expect(read(OLD)).toBe(bundled(OLD));
    // A top-level helper upgrade restored because it was missing is recorded.
    expect(recorded('memory.cjs')).toBe(sha256(bundled('memory.cjs')));
    expect(existsSync(path('shipped-hashes.json'))).toBe(false);
  }, 120_000);

  it('init --force keeps unrecorded user helpers', async () => {
    for (const rel of USER_FILES) put(rel, MINE);
    put(OLD, OLD_SHIPPED);

    await writeHelpers(
      dir,
      { ...DEFAULT_INIT_OPTIONS, targetDir: dir, force: true },
      freshResult(),
    );

    for (const rel of USER_FILES) expectKept(rel, MINE);
    expect(read(OLD)).toBe(bundled(OLD));
    expect(existsSync(path('shipped-hashes.json'))).toBe(false);
  });

  it('init --force keeps a renamed-away helper the user edited, and says so', async () => {
    put('router.cjs', MINE);
    put('graphify-freshen.cjs', '// installed by an older release\n');
    record('graphify-freshen.cjs', '// installed by an older release\n');
    const result = freshResult();

    await writeHelpers(dir, { ...DEFAULT_INIT_OPTIONS, targetDir: dir, force: true }, result);

    expect(read('router.cjs')).toBe(MINE);
    expect(existsSync(path('graphify-freshen.cjs'))).toBe(false);
    expect(result.warnings?.join('\n')).toContain('.claude/helpers/router.cjs');
  });

  it('the Antigravity-only helper copy keeps the user’s files under --force', async () => {
    put('statusline.cjs', MINE, '.gemini');
    put('statusline.sh', MINE, '.gemini');
    const options = {
      ...DEFAULT_INIT_OPTIONS,
      targetDir: dir,
      force: true,
      components: { ...DEFAULT_INIT_OPTIONS.components, helpers: false, antigravity: true },
    };

    await writeGeminiFiles(dir, options, freshResult());

    expectKept('statusline.cjs', MINE, '.gemini');
    expectKept('statusline.sh', MINE, '.gemini');
    expect(read('hook-handler.cjs', '.gemini')).toBe(bundled('hook-handler.cjs'));
    expect(existsSync(path('shipped-hashes.json', '.gemini'))).toBe(false);
  });
});
