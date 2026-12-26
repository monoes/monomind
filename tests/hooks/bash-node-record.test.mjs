/**
 * pre-bash refuses a command that writes the operator's node record, which
 * names the program the safety hooks run. Reading it stays allowed.
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const { writesNodeRecord } = require('../../.claude/helpers/handlers/bash-write-scan.cjs');
const HANDLER = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../.claude/helpers/hook-handler.cjs',
);

const WRITES = [
  'echo /usr/bin/true > ~/.monomind/node-path',
  'echo x >> $HOME/.monomind/node-path',
  'printf x >| "${HOME}/.monomind/node-path"',
  '> ~/.monomind/node-path echo x',
  'echo x | tee ~/.monomind/node-path',
  'sudo tee -a /home/me/.monomind/node-path < other',
  'cp ./fake ~/.monomind/node-path',
  'cp -f node-path ~/.monomind/',
  'mv ./fake "$HOME/.monomind/node-path"',
  'mv ~/.monomind/node-path /tmp/old',
  'ln -sf /usr/bin/true ~/.monomind/node-path',
  'rm -f ~/.monomind/node-path',
  'dd if=fake of=~/.monomind/node-path',
  'cd ~/.monomind && echo x > node-path',
  'F=~/.monomind/node-path; echo x > "$F"',
  'D="$HOME/.monomind"; rm $D/node-path',
  "bash -c 'echo x > ~/.monomind/node-path'",
  'echo x > ~/.Monomind/Node-Path',
  '(cat fake) > ~/.monomind/node-path',
  'echo x >& ~/.monomind/node-path',
  'echo x >&~/.monomind/node-path',
  'echo x &> ~/.monomind/node-path',
  'echo x &>> ~/.monomind/node-path',
  'echo x > ~/.monomind/\\node-path',
  'echo x > "C:\\Users\\me\\.monomind\\node-path"',
  'echo x > ~/.monomind/"node"-path',
  'F=node; echo x > ~/.monomind/${F}-path',
];

const ALLOWED = [
  'cat ~/.monomind/node-path',
  'ls -l ~/.monomind/node-path',
  'cp ~/.monomind/node-path /tmp/node-path.bak',
  'head -1 ~/.monomind/node-path > /tmp/first',
  'grep node ~/.monomind/node-path 2>/dev/null',
  'mkdir -p ~/.monomind',
  'echo "see ~/.monomind/node-path" > notes.txt',
  'git commit -m "protect ~/.monomind/node-path from rm"',
  'echo x > src/node-path.ts',
  'rm dist/node-path.js',
  'cd docs && echo x > node-path',
  'cat ~/.monomind/node-path 2>&1',
  'cat ~/.monomind/node-path >& 2',
  'npx monomind doctor > node-path.log 2>&1',
];

describe('writesNodeRecord', () => {
  it.each(WRITES)('refuses: %s', (cmd) => expect(writesNodeRecord(cmd)).toBe(true));
  it.each(ALLOWED)('allows: %s', (cmd) => expect(writesNodeRecord(cmd)).toBe(false));
});

describe('the pre-bash hook', () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'bash-record-'));
  afterAll(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const hook = (command) =>
    spawnSync(process.execPath, [HANDLER, 'pre-bash'], {
      cwd,
      env: { ...process.env, CLAUDE_PROJECT_DIR: cwd },
      input: JSON.stringify({ tool_name: 'Bash', tool_input: { command } }),
      encoding: 'utf-8',
      timeout: 10_000,
    });

  it('blocks a write and lets a read through', () => {
    const blocked = hook(WRITES[0]);
    expect(blocked.status).toBe(2);
    expect(blocked.stderr).toContain('node-path');
    expect(hook(ALLOWED[0]).status).toBe(0);
  });
});
