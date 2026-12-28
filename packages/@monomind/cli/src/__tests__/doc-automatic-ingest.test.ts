/**
 * An ingest nobody asked for (session start, init) leaves out what git ignores
 * and what `.monomindignore` names. A path a user named in `doc ingest` is
 * remembered, so a later automatic run keeps reading it.
 *
 * Real bridge, store and git in a temp project, no embedding model.
 */

import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DOC_EXTENSIONS } from '../capabilities/cap-documents.js';
import { ingestCommand } from '../commands/doc-ingest.js';
import { namedTargets, rememberNamed } from '../knowledge/document-exclusion.js';
import { monomindIgnore } from '../knowledge/document-ignore.js';
import {
  forgetStaleAutomatic,
  ingestDirectory,
  ingestDocument,
  isSweptDocument,
  listDocuments,
} from '../knowledge/document-pipeline.js';
import { shutdownBridge } from '../memory/memory-bridge.js';

const ORIGINAL_CWD = process.cwd();
const ENV = [
  'MONOMIND_GLOBAL_BRAIN_DIR',
  'MONOMIND_NO_LOCAL_EMBEDDINGS',
  'MONOMIND_CWD',
  'MONOMIND_DOC_INGEST_AUTOMATIC',
] as const;
const saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
const made: string[] = [];
let root = '';

const gitEnv = () =>
  Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
const git = (...args: string[]) => execFileSync('git', args, { cwd: root, env: gitEnv() });

beforeEach(() => {
  const work = mkdtempSync(join(realpathSync(tmpdir()), 'mm-auto-'));
  made.push(work);
  root = join(work, 'project');
  mkdirSync(join(root, '.monomind'), { recursive: true });
  process.env.MONOMIND_GLOBAL_BRAIN_DIR = join(work, 'global-brain');
  process.env.MONOMIND_NO_LOCAL_EMBEDDINGS = '1';
  delete process.env.MONOMIND_CWD;
  delete process.env.MONOMIND_DOC_INGEST_AUTOMATIC;
  process.chdir(root);
  git('init', '-q');
});

afterEach(async () => {
  await shutdownBridge();
  process.chdir(ORIGINAL_CWD);
});

afterAll(() => {
  for (const k of ENV) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

const body = (marker: string) => `# Guide\n\n${`${marker} calibration notes. `.repeat(12)}\n`;

function write(file: string, text = body(file)): string {
  const full = join(root, file);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, text);
  return full;
}

const indexed = () =>
  listDocuments(root)
    .map((m) => relative(root, m.filePath).replace(/\\/g, '/'))
    .sort();

const automatic = (file: string) =>
  ingestDocument(join(root, file), 'shared', root, undefined, { automatic: true });
const automaticSweep = (dir: string) =>
  ingestDirectory(join(root, dir), 'shared', { rootDir: root, automatic: true });

const run = (...args: string[]) =>
  ingestCommand.action!({ args, flags: { _: [] }, cwd: root, interactive: false });

describe('automatic ingest', () => {
  it('leaves out a named file git ignores or .monomindignore names', async () => {
    write('.gitignore', 'private-notes.md\nCLAUDE.local.md\n');
    write('.monomindignore', 'secret.md\n');
    for (const f of ['private-notes.md', 'CLAUDE.local.md', 'secret.md', 'README.md']) write(f);

    for (const f of ['private-notes.md', 'CLAUDE.local.md', 'secret.md']) {
      const result = await automatic(f);
      expect(result.excluded).toBe(true);
      expect(result.error).toMatch(/\.gitignore|\.monomindignore/);
    }
    await automatic('README.md');

    expect(indexed()).toEqual(['README.md']);
  });

  it('reads a gitignored file a user named, or a ! pattern re-includes', async () => {
    write('.gitignore', '*.local.md\n');
    write('.monomindignore', '!team.local.md\n');
    write('mine.local.md');
    write('team.local.md');
    rememberNamed(root, 'shared', join(root, 'mine.local.md'));

    await automatic('mine.local.md');
    await automatic('team.local.md');

    expect(indexed()).toEqual(['mine.local.md', 'team.local.md']);
  });

  it('keeps .monomindignore above a remembered name', async () => {
    write('.monomindignore', 'mine.md\n');
    write('mine.md');
    rememberNamed(root, 'shared', join(root, 'mine.md'));

    expect((await automatic('mine.md')).excluded).toBe(true);
    expect(indexed()).toEqual([]);
  });

  it('leaves a gitignored directory alone until a user names it', async () => {
    write('.gitignore', 'docs/*\n*.draft.md\n');
    write('docs/plan.md');
    write('docs/idea.draft.md');

    await automaticSweep('docs');
    expect(indexed()).toEqual([]);

    rememberNamed(root, 'shared', join(root, 'docs'));
    await automaticSweep('docs');
    expect(indexed()).toEqual(['docs/plan.md']);
  });

  it('still takes the files of a directory that git does not ignore', async () => {
    write('.gitignore', 'docs/*\n!docs/public/\n');
    write('docs/local.md');
    write('docs/public/page.md');

    await automaticSweep('docs');

    expect(indexed()).toEqual(['docs/public/page.md']);
  });
});

describe('doc ingest', () => {
  it('remembers what a user names', async () => {
    write('.gitignore', 'notes/\nmine.md\n');
    write('notes/a.md');
    write('mine.md');

    await run('notes', 'mine.md');

    expect(indexed()).toEqual(['mine.md', 'notes/a.md']);
    expect(namedTargets(root, 'shared').sort()).toEqual(
      [join(root, 'mine.md'), join(root, 'notes')].sort(),
    );
  });

  it('remembers nothing on an automatic run, and indexes nothing ignored', async () => {
    write('.gitignore', 'private-notes.md\n');
    write('private-notes.md');
    write('README.md');
    process.env.MONOMIND_DOC_INGEST_AUTOMATIC = '1';

    await run('private-notes.md', 'README.md');

    expect(indexed()).toEqual(['README.md']);
    expect(namedTargets(root, 'shared')).toEqual([]);
  });
});

// The hooks are CommonJS and cannot import the CLI, so they carry their own
// matcher. This holds the two to the same answers.
describe('the hooks agree with the CLI', () => {
  const helpers = join(dirname(fileURLToPath(import.meta.url)), '../../../../../.claude/helpers');
  const load = createRequire(import.meta.url);
  const hook = load(join(helpers, 'utils/doc-ignore.cjs')) as {
    monomindVerdict(file: string, isDirectory?: boolean): string | undefined;
  };

  it('on the extensions an ingest takes', () => {
    const reindex = load(join(helpers, 'handlers/knowledge-reindex.cjs')) as {
      DOC_EXTENSIONS: string[];
    };

    expect([...reindex.DOC_EXTENSIONS].sort()).toEqual([...DOC_EXTENSIONS].sort());
  });

  it('on .monomindignore patterns', () => {
    write(
      '.monomindignore',
      [
        '# comment',
        '*.secret.md',
        '!keep.secret.md',
        '/anchored.md',
        'drafts/',
        'docs/**/wip.md',
        'a?.txt',
        '[!x]-note.md',
        '\\#hash.md',
        'logs/**',
        '',
      ].join('\n'),
    );
    write('sub/.monomindignore', '!anchored.md\nlocal.md\n');
    const files = [
      'x.secret.md',
      'keep.secret.md',
      'anchored.md',
      'sub/anchored.md',
      'sub/local.md',
      'local.md',
      'drafts/a.md',
      'drafts/keep.secret.md',
      'deep/drafts/b.md',
      'docs/wip.md',
      'docs/a/b/wip.md',
      'ab.txt',
      'abc.txt',
      'y-note.md',
      'x-note.md',
      '#hash.md',
      'logs/one/two.md',
      'README.md',
    ];
    const cli = monomindIgnore();
    for (const file of files) {
      expect([file, hook.monomindVerdict(join(root, file))]).toEqual([
        file,
        cli.verdict(join(root, file)),
      ]);
    }
    for (const dir of ['drafts', 'deep/drafts', 'logs', 'docs']) {
      expect([dir, hook.monomindVerdict(join(root, dir), true)]).toEqual([
        dir,
        cli.verdict(join(root, dir), true),
      ]);
    }
  });
});

describe('deleted folders, missing files, and nested checkouts', () => {
  const DAY = 24 * 60 * 60 * 1000;

  it('archives deleted top-level folders and missing files in existing folders after 7 days and 3 distinct-day runs', async () => {
    write('other/guide.md');
    write('plugins/gone.md');
    write('plugins/stay.md');
    await run('.');
    expect(indexed()).toEqual(['other/guide.md', 'plugins/gone.md', 'plugins/stay.md']);

    rmSync(join(root, 'other'), { recursive: true, force: true });
    rmSync(join(root, 'plugins/gone.md'));

    const day0 = Date.UTC(2026, 0, 1);
    await forgetStaleAutomatic(root, { now: day0 });
    expect(indexed()).toEqual(['other/guide.md', 'plugins/gone.md', 'plugins/stay.md']);

    // Second run on day 4 keeps them (under 7 days and < 3 runs)
    await forgetStaleAutomatic(root, { now: day0 + 4 * DAY });
    expect(indexed()).toEqual(['other/guide.md', 'plugins/gone.md', 'plugins/stay.md']);

    // Third distinct-day run on day 8 (gap 4d <= 7d, span 8d >= 7d) archives them
    const report = await forgetStaleAutomatic(root, { now: day0 + 8 * DAY });
    expect(indexed()).toEqual(['plugins/stay.md']);
    expect(report?.archivePath && existsSync(report.archivePath)).toBe(true);
    const archived = readFileSync(report!.archivePath!, 'utf8');
    expect(archived).toContain('other/guide.md');
    expect(archived).toContain('plugins/gone.md');
  });

  it('never drops records from empty nested folders, dangling links, or mount points', async () => {
    write('mnt/share/doc.md');
    write('linked/doc.md');
    write('vol/doc.md');
    await run('.');
    expect(indexed()).toEqual(['linked/doc.md', 'mnt/share/doc.md', 'vol/doc.md']);

    // Empty nested folder (unmounted share)
    rmSync(join(root, 'mnt/share/doc.md'));
    // Dangling symlink replacing folder on the way
    rmSync(join(root, 'linked'), { recursive: true, force: true });
    symlinkSync(join(root, 'does-not-exist-target'), join(root, 'linked'));
    // Missing file under a mount point (different device from project root)
    rmSync(join(root, 'vol/doc.md'));
    write('vol/keep.txt', 'still here');

    const rootDev = 100;
    const volPath = join(root, 'vol');
    const devOf = (p: string) => (p === volPath || p.startsWith(`${volPath}/`) ? 200 : rootDev);

    const day0 = Date.UTC(2026, 0, 1);
    await forgetStaleAutomatic(root, { now: day0, devOf });
    await forgetStaleAutomatic(root, { now: day0 + 4 * DAY, devOf });
    await forgetStaleAutomatic(root, { now: day0 + 8 * DAY, devOf });

    expect(indexed()).toEqual(['linked/doc.md', 'mnt/share/doc.md', 'vol/doc.md']);
  });

  it('treats folders containing only dot files, Icon, desktop.ini, or Thumbs.db as empty', async () => {
    const strays = [
      ['s1', '.DS_Store'],
      ['s2', '.gitkeep'],
      ['s3', 'Icon'],
      ['s4', 'desktop.ini'],
      ['s5', 'Thumbs.db'],
    ] as const;
    for (const [dir] of strays) write(`mnt/${dir}/doc.md`);
    await run('.');

    for (const [dir, stray] of strays) {
      rmSync(join(root, `mnt/${dir}/doc.md`));
      write(`mnt/${dir}/${stray}`, '');
    }

    const day0 = Date.UTC(2026, 0, 1);
    await forgetStaleAutomatic(root, { now: day0 });
    await forgetStaleAutomatic(root, { now: day0 + 4 * DAY });
    await forgetStaleAutomatic(root, { now: day0 + 8 * DAY });

    expect(indexed()).toEqual(strays.map(([dir]) => `mnt/${dir}/doc.md`));
  });

  it('still forgets documents deleted from a docs folder that keeps a hidden file', async () => {
    write('docs/a.md');
    write('docs/.gitkeep', '');
    await run('.');
    rmSync(join(root, 'docs/a.md'));

    await forgetStaleAutomatic(root);

    expect(indexed()).toEqual([]);
  });

  it('requires continuous absence (resets after >7d gap, requires 3 distinct days, clears on restore)', async () => {
    write('data/a.md');
    write('data/b.md');
    write('keep.md');
    await run('.');

    rmSync(join(root, 'data'), { recursive: true, force: true });
    const day0 = Date.UTC(2026, 0, 1);

    // Day 0 -> Day 30 (gap > 7 days): must reset the count, not drop!
    await forgetStaleAutomatic(root, { now: day0 });
    await forgetStaleAutomatic(root, { now: day0 + 30 * DAY });
    expect(indexed()).toEqual(['data/a.md', 'data/b.md', 'keep.md']);

    // Day 37 (only 2 distinct days since reset: day 30 and day 37): still kept!
    await forgetStaleAutomatic(root, { now: day0 + 37 * DAY });
    expect(indexed()).toEqual(['data/a.md', 'data/b.md', 'keep.md']);

    // Restore data/a.md on day 38 -> clears its entry; data/b.md reaches 3rd distinct day and drops!
    write('data/a.md');
    await forgetStaleAutomatic(root, { now: day0 + 38 * DAY });
    expect(indexed()).toEqual(['data/a.md', 'keep.md']);

    // Delete data/a.md again on day 39 -> starts fresh, not dropped immediately
    rmSync(join(root, 'data/a.md'));
    await forgetStaleAutomatic(root, { now: day0 + 39 * DAY });
    expect(indexed()).toEqual(['data/a.md', 'keep.md']);
  });

  it('keeps the empty-folder guard and never drops files the user added by hand', async () => {
    write('mounted/a.md');
    await run('.');
    write('manual/note.md');
    await run('manual/note.md');
    expect(indexed()).toEqual(['manual/note.md', 'mounted/a.md']);

    // Empty folder (looks like an unmounted volume) and deleted hand-named file
    rmSync(join(root, 'mounted/a.md'));
    rmSync(join(root, 'manual'), { recursive: true, force: true });

    const day0 = Date.UTC(2026, 0, 1);
    await forgetStaleAutomatic(root, { now: day0 });
    await forgetStaleAutomatic(root, { now: day0 + 8 * DAY });
    expect(indexed()).toEqual(['manual/note.md', 'mounted/a.md']);

    const archiveDir = join(root, '.monomind/knowledge/archive');
    expect(existsSync(archiveDir) ? readdirSync(archiveDir) : []).toEqual([]);
  });

  it('keeps nested independent repos, submodules, and other-repo worktrees while skipping same-repo linked worktrees', async () => {
    write('README.md');
    git('config', 'user.email', 'test@example.invalid');
    git('config', 'user.name', 'Test');
    git('add', 'README.md');
    git('commit', '-q', '-m', 'init');

    // 1. Nested independent repository (its own .git directory)
    mkdirSync(join(root, 'nested-repo'), { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: join(root, 'nested-repo'), env: gitEnv() });
    write('nested-repo/inside.md');

    // 2. Git submodule (gitdir points into .git/modules/...)
    write(
      '.gitmodules',
      '[submodule "libs/sub"]\n\tpath = libs/sub\n\turl = https://example.invalid/sub.git\n',
    );
    mkdirSync(join(root, '.git/modules/libs/sub'), { recursive: true });
    write('libs/sub/.git', 'gitdir: ../../.git/modules/libs/sub\n');
    write('libs/sub/guide.md');

    // 3. Linked worktree of the SAME repository
    git('worktree', 'add', '-q', '-b', 'wt-same', join(root, 'same-wt'));
    write('same-wt/notes.md');

    // 4. Linked worktree of ANOTHER repository
    const otherRepo = join(dirname(root), 'other-repo');
    mkdirSync(otherRepo, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: otherRepo, env: gitEnv() });
    execFileSync('git', ['config', 'user.email', 'test@example.invalid'], {
      cwd: otherRepo,
      env: gitEnv(),
    });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: otherRepo, env: gitEnv() });
    writeFileSync(join(otherRepo, 'init.keep'), 'hi\n');
    execFileSync('git', ['add', 'init.keep'], { cwd: otherRepo, env: gitEnv() });
    execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: otherRepo, env: gitEnv() });
    execFileSync('git', ['worktree', 'add', '-q', '-b', 'wt-other', join(root, 'other-wt')], {
      cwd: otherRepo,
      env: gitEnv(),
    });
    write('other-wt/doc.md');

    await run('.');
    expect(indexed()).toEqual([
      'README.md',
      'libs/sub/guide.md',
      'nested-repo/inside.md',
      'other-wt/doc.md',
    ]);

    // A follow-up automatic sweep must not forget the already-indexed nested repo docs
    await forgetStaleAutomatic(root, { now: Date.UTC(2026, 0, 1) });
    await forgetStaleAutomatic(root, { now: Date.UTC(2026, 0, 10) });
    expect(indexed()).toEqual([
      'README.md',
      'libs/sub/guide.md',
      'nested-repo/inside.md',
      'other-wt/doc.md',
    ]);

    // Explicitly naming the same-repo worktree still indexes it
    await run('same-wt');
    expect(indexed()).toEqual([
      'README.md',
      'libs/sub/guide.md',
      'nested-repo/inside.md',
      'other-wt/doc.md',
      'same-wt/README.md',
      'same-wt/notes.md',
    ]);
  });

  it('works when the project itself is a linked worktree', async () => {
    write('README.md');
    git('config', 'user.email', 'test@example.invalid');
    git('config', 'user.name', 'Test');
    git('add', 'README.md');
    git('commit', '-q', '-m', 'init');

    const wtProject = join(dirname(root), 'wt-project');
    git('worktree', 'add', '-q', '-b', 'wt-proj', wtProject);
    mkdirSync(join(wtProject, '.monomind'), { recursive: true });

    // Nested linked worktree of the same main repository inside wtProject
    git('worktree', 'add', '-q', '-b', 'wt-inner', join(wtProject, 'inner-wt'));
    writeFileSync(join(wtProject, 'inner-wt/skip.md'), body('inner-wt/skip.md'));

    // Independent nested repo inside wtProject
    mkdirSync(join(wtProject, 'indep'), { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: join(wtProject, 'indep'), env: gitEnv() });
    writeFileSync(join(wtProject, 'indep/keep.md'), body('indep/keep.md'));

    // Submodule of wtProject (its gitdir sits under <common>/worktrees/wt-proj/modules/sub)
    const subGitDir = join(root, '.git/worktrees/wt-proj/modules/sub');
    mkdirSync(subGitDir, { recursive: true });
    mkdirSync(join(wtProject, 'sub'), { recursive: true });
    writeFileSync(join(wtProject, 'sub/.git'), `gitdir: ${subGitDir}\n`);
    writeFileSync(join(wtProject, 'sub/guide.md'), body('sub/guide.md'));

    await ingestDirectory(wtProject, 'shared', { rootDir: wtProject });
    const wtIndexed = listDocuments(wtProject)
      .map((m) => relative(wtProject, m.filePath).replace(/\\/g, '/'))
      .sort();
    expect(wtIndexed).toEqual(['README.md', 'indep/keep.md', 'sub/guide.md']);
  });

  it('indexes and watches a worktree or its parent when named by the user', async () => {
    write('README.md');
    git('config', 'user.email', 'test@example.invalid');
    git('config', 'user.name', 'Test');
    git('add', 'README.md');
    git('commit', '-q', '-m', 'init');

    mkdirSync(join(root, 'wts'), { recursive: true });
    git('worktree', 'add', '-q', '-b', 'wt-y', join(root, 'wts/y'));
    write('wts/y/n.md');

    // Before naming, the watcher skips the same-repo worktree
    expect(isSweptDocument(root, join(root, 'wts/y/n.md'))).toBe(false);

    // Naming the parent folder `wts` indexes the worktree inside it and lets the watcher see it
    await run('wts');
    expect(indexed()).toEqual(['wts/y/README.md', 'wts/y/n.md']);
    expect(isSweptDocument(root, join(root, 'wts/y/n.md'))).toBe(true);

    // Naming a worktree directly also lets the watcher see files inside it
    git('worktree', 'add', '-q', '-b', 'wt-z', join(root, 'z'));
    write('z/note.md');
    expect(isSweptDocument(root, join(root, 'z/note.md'))).toBe(false);
    await run('z');
    expect(isSweptDocument(root, join(root, 'z/note.md'))).toBe(true);
  });
});
