/**
 * The prompt hook's keyword fallback (utils/micro-agents.cjs) builds
 * .monomind/knowledge/chunks.jsonl from project files. It applies the ignore
 * rules: .monomindignore to every source, git's to all but the instruction
 * files.
 */

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const modulePath = path.resolve(__dirname, '../../.claude/helpers/utils/micro-agents.cjs');

const saved = {
  dir: process.env.CLAUDE_PROJECT_DIR,
  quiet: process.env.MONOMIND_HOOK_QUIET,
};
let root;
let knowledge;

const gitEnv = () =>
  Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));

function write(file, text) {
  const full = path.join(root, file);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, text);
}

/** One section long enough to be kept, naming the file it came from. */
const section = (marker) => `# ${marker}\n\n${`${marker} calibration notes. `.repeat(4)}\n`;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-fallback-'));
  knowledge = path.join(root, '.monomind', 'knowledge');
  fs.mkdirSync(knowledge, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: root, env: gitEnv() });
  process.env.CLAUDE_PROJECT_DIR = root;
  delete process.env.MONOMIND_HOOK_QUIET;
  write('.gitignore', 'docs/\nCLAUDE.local.md\nREADME.md\n.monomind/\n');
  write('CLAUDE.md', section('amber'));
  write('CLAUDE.local.md', section('jade'));
  write('README.md', section('opal'));
  write('CONTRIBUTING.md', section('ruby'));
  write('docs/plan.md', section('onyx'));
  write('docs/todo.md', section('topaz'));
});

afterEach(() => {
  if (saved.dir === undefined) delete process.env.CLAUDE_PROJECT_DIR;
  else process.env.CLAUDE_PROJECT_DIR = saved.dir;
  if (saved.quiet === undefined) delete process.env.MONOMIND_HOOK_QUIET;
  else process.env.MONOMIND_HOOK_QUIET = saved.quiet;
  fs.rmSync(root, { recursive: true, force: true });
});

/** The module reads the project directory when it is loaded. */
function load() {
  delete require.cache[modulePath];
  return require(modulePath);
}

function build() {
  const lines = [];
  const original = console.log;
  console.log = (...a) => lines.push(a.join(' '));
  try {
    load()._autoIndexKnowledge(knowledge);
  } finally {
    console.log = original;
  }
  return lines;
}

const sources = () =>
  [
    ...new Set(
      fs
        .readFileSync(path.join(knowledge, 'chunks.jsonl'), 'utf-8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line).metadata.filePath)
        .filter(Boolean)
        .map((file) => path.relative(root, file).replace(/\\/g, '/')),
    ),
  ].sort();

const search = (query) =>
  load()._buildKnowledgeSearchFn(knowledge)(query, { namespace: 'knowledge:shared' });

const name = (file) =>
  write(
    '.monomind/knowledge/named-paths.jsonl',
    `${JSON.stringify({ path: path.join(root, file), scope: 'shared' })}\n`,
  );

describe('keyword fallback sources', () => {
  it('keeps the instruction files and leaves out other gitignored files', () => {
    build();

    expect(sources()).toEqual(['CLAUDE.local.md', 'CLAUDE.md', 'CONTRIBUTING.md']);
  });

  it('reads a gitignored docs/ a user named', () => {
    name('docs');

    build();

    expect(sources()).toContain('docs/plan.md');
    expect(sources()).toContain('docs/todo.md');
    expect(sources()).not.toContain('README.md');
  });

  it('reads a gitignored file a ! pattern re-includes', () => {
    write('.monomindignore', '!README.md\n');

    build();

    expect(sources()).toContain('README.md');
  });

  it('leaves out what .monomindignore names and says which instruction file it lost', () => {
    write('.monomindignore', 'CLAUDE.local.md\nCONTRIBUTING.md\n');

    const said = build().join('\n');

    expect(sources()).toEqual(['CLAUDE.md']);
    expect(said).toContain('CLAUDE.local.md');
    expect(said).toContain('.monomindignore');
  });

  it('rebuilds without a file once a rule names it', () => {
    build();
    write('.monomindignore', 'CONTRIBUTING.md\n');

    build();

    expect(sources()).not.toContain('CONTRIBUTING.md');
    expect(fs.readFileSync(path.join(knowledge, 'chunks.jsonl'), 'utf-8')).not.toContain('ruby');
  });

  it('stops returning excluded text before the next rebuild', async () => {
    build();
    expect(await search('ruby calibration')).not.toEqual([]);

    write('.monomindignore', 'CONTRIBUTING.md\n');
    const hits = await search('ruby calibration');

    expect(hits.map((h) => h.value).join('\n')).not.toContain('ruby');
  });
});
