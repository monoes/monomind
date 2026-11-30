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
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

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

  it('marks the run it starts as automatic', () => {
    const c = command();

    expect(c.env.MONOMIND_DOC_INGEST_AUTOMATIC).toBe('1');
  });
});
