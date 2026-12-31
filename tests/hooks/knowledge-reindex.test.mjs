/**
 * Tests for .claude/helpers/handlers/knowledge-reindex.cjs: what the
 * session-start reindex takes, and when it runs.
 */

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const helpers = path.resolve(__dirname, '../../.claude/helpers');
const reindex = require(path.join(helpers, 'handlers/knowledge-reindex.cjs'));

let root;
const made = [];

const gitEnv = () =>
  Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
const git = (...args) => execFileSync('git', args, { cwd: root, env: gitEnv() });

function write(file, text = `# ${file}\n`) {
  const full = path.join(root, file);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, text);
  return full;
}

/** A project-local `monomind` that records how it was run. */
function fakeCli() {
  const record = path.join(root, '.monomind', 'ran.json');
  const bin = path.join(root, 'node_modules', '.bin', 'monomind');
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.writeFileSync(
    bin,
    `#!/usr/bin/env node
require('fs').writeFileSync(${JSON.stringify(record)}, JSON.stringify({
  args: process.argv.slice(2),
  automatic: process.env.MONOMIND_DOC_INGEST_AUTOMATIC || null,
}));
`,
    { mode: 0o755 },
  );
  return record;
}

beforeEach(() => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-reindex-'));
  made.push(work);
  root = path.join(work, 'project');
  fs.mkdirSync(path.join(root, '.monomind', 'knowledge'), { recursive: true });
});

afterEach(() => {
  fs.rmSync(made.pop(), { recursive: true, force: true });
});

describe('what the session-start reindex takes', () => {
  beforeEach(() => {
    git('init', '-q');
    fakeCli();
    write('.gitignore', 'private-notes.md\nCLAUDE.local.md\nnode_modules/\n.monomind/\n');
    write('README.md');
    write('private-notes.md');
    write('CLAUDE.local.md');
  });

  const command = () => reindex.knowledgeIngestCommand(root, '');

  it('leaves out gitignored files and names them', () => {
    write('.monomindignore', 'secret.md\n');
    write('secret.md');

    const c = command();

    expect(c.targets).toEqual(['README.md']);
    expect(c.args).toEqual(['doc', 'ingest', 'README.md']);
    expect(c.leftOut.map((l) => `${l.name} ${l.by}`)).toEqual([
      'CLAUDE.local.md .gitignore',
      'private-notes.md .gitignore',
      'secret.md .monomindignore',
    ]);
  });

  it('keeps a gitignored file a user named, and one a ! pattern re-includes', () => {
    write('.monomindignore', '!CLAUDE.local.md\n');
    write(
      '.monomind/knowledge/named-paths.jsonl',
      `${JSON.stringify({ path: path.join(root, 'private-notes.md'), scope: 'shared' })}\n`,
    );

    expect(command().targets).toEqual(['CLAUDE.local.md', 'README.md', 'private-notes.md']);
  });

  it('leaves out a gitignored docs/ until a user names it', () => {
    write('.gitignore', 'docs/\n');
    write('docs/plan.md');

    expect(command().targets).not.toContain('docs');

    write(
      '.monomind/knowledge/named-paths.jsonl',
      `${JSON.stringify({ path: path.join(root, 'docs'), scope: 'shared' })}\n`,
    );
    expect(command().targets).toContain('docs');
  });

  it('takes what a user named inside a left-out docs/', () => {
    write('.gitignore', 'docs/\n');
    write('docs/plans/q1.md');
    write('docs/other.md');
    const named = path.join(root, 'docs', 'plans');
    write(
      '.monomind/knowledge/named-paths.jsonl',
      `${JSON.stringify({ path: named, scope: 'shared' })}\n`,
    );

    const c = command();

    expect(c.targets).toContain('docs/plans');
    expect(c.targets).not.toContain('docs');
    // The record under it is covered by that target, so it starts no run alone.
    const record = JSON.stringify({
      filePath: path.join(named, 'q1.md'),
      contentHash: 'h',
      chunkCount: 1,
      scope: 'shared',
    });
    const log = write('.monomind/knowledge/doc-metadata.jsonl', `${record}\n`);
    const later = new Date(Date.now() + 60_000);
    fs.utimesSync(log, later, later);
    const lines = [];
    reindex.reindexKnowledge(root, (line) => lines.push(line));
    expect(lines.filter((line) => line.startsWith('[KNOWLEDGE_REINDEX]'))).toEqual([]);
  });

  it('marks the run it starts as automatic', () => {
    const c = command();

    expect(c.env.MONOMIND_DOC_INGEST_AUTOMATIC).toBe('1');
  });
});

describe('when the session-start reindex runs', () => {
  const past = new Date(Date.now() - 3600_000);
  const meta = () => path.join(root, '.monomind', 'knowledge', 'doc-metadata.jsonl');
  const marker = () => path.join(root, '.monomind', 'knowledge', 'reindex-check.json');

  /** A file as old as anything indexed. */
  function old(file, text) {
    const full = write(file, text);
    fs.utimesSync(full, past, past);
    return full;
  }

  /** The metadata log, written last: nothing looks newer than it. */
  function indexed(...files) {
    const records = files.map((file) => {
      const full = path.join(root, file);
      const size = fs.existsSync(full) ? fs.statSync(full).size : 10;
      return JSON.stringify({
        filePath: full,
        contentHash: 'h',
        chunkCount: 1,
        scope: 'shared',
        size,
      });
    });
    fs.writeFileSync(meta(), `${records.join('\n')}\n`);
    // Older than anything written from now on, whatever the clock's grain.
    const then = new Date(Date.now() - 1800_000);
    fs.utimesSync(meta(), then, then);
  }

  /** One session start, past the 30-minute limit; true when it re-ingests. */
  function starts() {
    if (fs.existsSync(marker())) {
      const seen = JSON.parse(fs.readFileSync(marker(), 'utf-8'));
      fs.writeFileSync(marker(), JSON.stringify({ ...seen, ts: 0 }));
    }
    const lines = [];
    reindex.reindexKnowledge(root, (line) => lines.push(line));
    return lines.some((line) => line.startsWith('[KNOWLEDGE_REINDEX] changed'));
  }

  beforeEach(() => {
    fakeCli();
    old('README.md');
    old('docs/plan.md');
  });

  it('does nothing when nothing changed', () => {
    indexed('README.md', 'docs/plan.md');

    expect(starts()).toBe(false);
  });

  it.each(['README.md', 'docs/plan.md'])('runs when %s is renamed', (file) => {
    indexed('README.md', 'docs/plan.md');
    // A rename keeps the modification time.
    fs.renameSync(path.join(root, file), path.join(root, file.replace('.md', '-new.md')));

    expect(starts()).toBe(true);
  });

  it('runs when a file changed size but kept its time', () => {
    indexed('README.md', 'docs/plan.md');
    old('docs/plan.md', 'a longer text than before\n');

    expect(starts()).toBe(true);
  });

  it.each([
    'rst',
    'tex',
    'csv',
    'tsv',
    'doc',
    'xlsx',
    'xls',
    'pptx',
    'ppt',
    'odt',
    'ods',
    'odp',
    'html',
    'htm',
    'xhtml',
    'mhtml',
    'mht',
    'rtf',
    'epub',
    'pages',
  ])('runs for a new .%s file', (extension) => {
    indexed('README.md', 'docs/plan.md');
    write(`docs/a/b/c/d/new.${extension}`);

    expect(starts()).toBe(true);
  });

  it('ignores a new file an ingest would not take', () => {
    indexed('README.md', 'docs/plan.md');
    write('docs/picture.png');
    write('docs/.hidden.md');
    write('docs/node_modules/pkg/readme.md');

    expect(starts()).toBe(false);
  });

  it('ignores a missing file the run would not forget', () => {
    fs.mkdirSync(path.join(root, 'doc'));
    fs.mkdirSync(path.join(root, 'src'));
    indexed('README.md', 'docs/plan.md', 'src/notes.md', 'doc/unmounted.md');

    expect(starts()).toBe(false);
  });

  it('treats folders outside docs/ with only dot files, Icon, desktop.ini, or Thumbs.db as empty', () => {
    write('mnt/a/.gitkeep', '');
    write('mnt/b/Icon', '');
    write('mnt/c/desktop.ini', '');
    write('mnt/d/Thumbs.db', '');
    indexed(
      'README.md',
      'docs/plan.md',
      'mnt/a/doc.md',
      'mnt/b/doc.md',
      'mnt/c/doc.md',
      'mnt/d/doc.md',
    );

    expect(starts()).toBe(false);
  });

  it('starts for a document deleted from a doc/ folder that keeps a hidden file', () => {
    write('doc/.gitkeep', '');
    indexed('README.md', 'docs/plan.md', 'doc/deleted.md');

    expect(starts()).toBe(true);
  });

  it('starts at most once per day for a deleted file outside docs/ and clears restored entries', () => {
    indexed('README.md', 'docs/plan.md', 'other/guide.md');

    // First session start sees other/guide.md gone -> spawns reindex
    expect(starts()).toBe(true);
    // Second session start the same day (past 30-min rate limit) -> does not spawn again for this reason
    expect(starts()).toBe(false);

    // Next day (>24h later) -> spawns again
    const seen = JSON.parse(fs.readFileSync(marker(), 'utf-8'));
    fs.writeFileSync(
      marker(),
      JSON.stringify({ ...seen, ts: 0, missingSweepTs: Date.now() - 25 * 3600_000 }),
    );
    const lines = [];
    reindex.reindexKnowledge(root, (line) => lines.push(line));
    expect(lines.some((line) => line.startsWith('[KNOWLEDGE_REINDEX] changed'))).toBe(true);

    // Restoring the file clears its entry from missing-paths.json on the next session start
    const missingFile = path.join(root, '.monomind', 'knowledge', 'missing-paths.json');
    const target = path.join(root, 'other', 'guide.md');
    fs.writeFileSync(
      missingFile,
      JSON.stringify({ [target]: { firstMissing: 1, lastMissing: 1, days: ['2026-01-01'] } }),
    );
    old('other/guide.md');
    expect(starts()).toBe(false);
    expect(fs.existsSync(missingFile)).toBe(false);
  });

  it('does not scan named paths against present records (linear work at 2667 records and 300 named paths)', () => {
    const dir = path.join(root, 'other');
    fs.mkdirSync(dir, { recursive: true });
    const records = [];
    for (let i = 0; i < 2667; i++) {
      const f = path.join(dir, `f${i}.md`);
      fs.writeFileSync(f, 'x\n');
      fs.utimesSync(f, past, past);
      records.push(
        JSON.stringify({
          filePath: f,
          contentHash: `h${i}`,
          chunkCount: 1,
          scope: 'shared',
          size: 2,
        }),
      );
    }
    fs.writeFileSync(meta(), `${records.join('\n')}\n`);
    const then = new Date(Date.now() - 1800_000);
    fs.utimesSync(meta(), then, then);

    const namedLines = [];
    for (let i = 0; i < 300; i++) {
      namedLines.push(JSON.stringify({ path: path.join(root, `named-${i}`), scope: 'shared' }));
    }
    write('.monomind/knowledge/named-paths.jsonl', `${namedLines.join('\n')}\n`);

    const docIgnore = require(path.join(helpers, 'utils/doc-ignore.cjs'));
    const cjsPath = require('node:path');
    const namedSpy = vi.spyOn(docIgnore, 'namedPaths');
    const resolveSpy = vi.spyOn(cjsPath, 'resolve');
    try {
      // With all 2667 records present, hasOtherMissing exits immediately without
      // reading namedPaths (only knowledgeIngestCommand calls ignore.namedPaths)
      // or scanning 2667 x 300 = 800,100 pairs via path.resolve.
      expect(starts()).toBe(false);
      expect(namedSpy).toHaveBeenCalledTimes(1);
      expect(resolveSpy.mock.calls.length).toBeLessThan(20_000);

      // With one missing record outside docs/, hasOtherMissing pre-resolves the
      // 300 named paths once (O(records + namedPaths), not O(records * namedPaths)).
      namedSpy.mockClear();
      resolveSpy.mockClear();
      fs.unlinkSync(path.join(dir, 'f0.md'));
      expect(starts()).toBe(true);
      expect(namedSpy).toHaveBeenCalledTimes(2);
      expect(resolveSpy.mock.calls.length).toBeLessThan(20_000);
    } finally {
      namedSpy.mockRestore();
      resolveSpy.mockRestore();
    }
  });

  it('runs when docs/ itself is gone', () => {
    indexed('README.md', 'docs/plan.md');
    fs.renameSync(path.join(root, 'docs'), path.join(root, 'documentation'));

    expect(starts()).toBe(true);
  });

  it('runs once when an ignore rule changes', () => {
    indexed('README.md', 'docs/plan.md');
    expect(starts()).toBe(false);

    write('docs/.monomindignore', 'plan.md\n');

    expect(starts()).toBe(true);
    expect(starts()).toBe(false);
  });

  it('runs when an indexed file is left out by the rules', () => {
    git('init', '-q');
    old('.gitignore', 'README.md\nnode_modules/\n.monomind/\n');
    indexed('README.md', 'docs/plan.md');

    expect(starts()).toBe(true);
  });

  it('refreshes an indexed top-level file of another type', () => {
    old('notes.txt', 'n\n');
    indexed('README.md', 'notes.txt');
    write('notes.txt', 'changed notes\n');

    expect(starts()).toBe(true);
    expect(reindex.knowledgeIngestCommand(root, '').targets).toContain('notes.txt');
  });
});

const posix = process.platform !== 'win32';

describe('the session-start reindex and links', () => {
  let elsewhere;
  beforeEach(() => {
    elsewhere = path.join(path.dirname(root), 'elsewhere');
    fs.mkdirSync(path.join(elsewhere, 'folder'), { recursive: true });
    fs.writeFileSync(path.join(elsewhere, 'credentials'), 'k\n');
    fs.writeFileSync(path.join(elsewhere, 'folder', 'notes.md'), '# n\n');
    fakeCli();
    write('README.md');
  });

  // reason: creating symlinks needs elevated rights on Windows
  it.skipIf(!posix)('leaves out a top-level file or docs/ that links outside the project', () => {
    fs.symlinkSync(path.join(elsewhere, 'credentials'), path.join(root, 'NOTES.md'));
    fs.symlinkSync(path.join(elsewhere, 'folder'), path.join(root, 'docs'));

    expect(reindex.knowledgeIngestCommand(root, '')?.targets ?? []).toEqual(['README.md']);
  });

  // reason: creating symlinks needs elevated rights on Windows
  it.skipIf(!posix)('takes a file link inside the project, not a docs/ that is a link', () => {
    write('documentation/guide.md');
    fs.symlinkSync(path.join(root, 'documentation'), path.join(root, 'docs'));
    fs.symlinkSync(path.join(root, 'README.md'), path.join(root, 'INDEX.md'));

    expect(reindex.knowledgeIngestCommand(root, '')?.targets).toEqual(['INDEX.md', 'README.md']);
  });
});
