/**
 * Session start keeps the operator's `~/.monomind/node-path` pointing at a
 * node that exists: when a record is there and does not list the running node,
 * it is rewritten under the rules `init` uses.
 */
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { recordNodePath } from '../../packages/@monomind/cli/src/init/node-resolve.js';

const require = createRequire(import.meta.url);
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'node-record-')));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

const load = () => require('../../.claude/helpers/utils/node-record.cjs');

function setup(record) {
  const base = fs.mkdtempSync(path.join(root, 'case-'));
  const home = path.join(base, 'home');
  const project = path.join(base, 'project');
  const file = path.join(home, '.monomind', 'node-path');
  const node = (dir) => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'node'), '');
    return path.join(dir, 'node');
  };
  fs.mkdirSync(path.join(home, '.monomind'), { recursive: true });
  fs.mkdirSync(project);
  if (record !== undefined) fs.writeFileSync(file, record);
  const read = () => (fs.existsSync(file) ? fs.readFileSync(file, 'utf-8') : undefined);
  return { base, home, project, node, read };
}

describe('refreshNodeRecord', () => {
  const refresh = (s, execPath, env = {}) =>
    load().refreshNodeRecord(s.project, { home: s.home, execPath, env });

  it('rewrites a record that does not list the running node, or is empty', () => {
    for (const record of ['/gone/node\n', '']) {
      const s = setup(record);
      const exec = s.node(path.join(s.base, 'v22'));
      refresh(s, exec);
      expect(s.read().split('\n')[0]).toBe(exec);
    }
  });

  it('leaves a record that leads to the running node', () => {
    const s = setup();
    const exec = s.node(path.join(s.base, 'v22'));
    fs.symlinkSync(exec, path.join(s.base, 'node'));
    const record = `${path.join(s.base, 'node')}\n`;
    fs.writeFileSync(path.join(s.home, '.monomind', 'node-path'), record);
    refresh(s, exec);
    expect(s.read()).toBe(record);
  });

  it('creates none, records no project node, and does nothing for a role', () => {
    const none = setup();
    refresh(none, none.node(path.join(none.base, 'v22')));
    expect(none.read()).toBeUndefined();

    const s = setup('/gone/node\n');
    refresh(s, s.node(path.join(s.project, 'bin')));
    refresh(s, s.node(path.join(s.base, 'v22')), { MONOMIND_ORG_ROLE: 'coder' });
    expect(s.read()).toBe('/gone/node\n');
  });

  it('writes what init writes', () => {
    const s = setup('');
    const exec = s.node(path.join(s.base, 'v22'));
    refresh(s, exec);
    const fromHelper = s.read();
    expect(recordNodePath(s.project, s.home, exec)).toBe(true);
    expect(s.read()).toBe(fromHelper);
  });
});

describe('session start', () => {
  it('refreshes a stale record', async () => {
    const s = setup('/gone/node\n');
    // `os.homedir()` of a worker thread does not follow process.env.HOME.
    const homedir = vi.spyOn(require('node:os'), 'homedir').mockReturnValue(s.home);
    const quiet = process.env.MONOMIND_HOOK_QUIET;
    process.env.MONOMIND_HOOK_QUIET = '1';
    try {
      const handler = require('../../.claude/helpers/handlers/session-restore-handler.cjs');
      await handler.handleRestore({
        hookInput: {},
        CWD: s.project,
        helpersDir: s.project,
        runWithTimeout: async () => null,
        _openMonographDb: () => null,
        _autoIndexKnowledge: () => 0,
        _buildKnowledgeSearchFn: () => async () => [],
        getMonographSuggestions: () => [],
      });
    } finally {
      homedir.mockRestore();
      if (quiet === undefined) delete process.env.MONOMIND_HOOK_QUIET;
      else process.env.MONOMIND_HOOK_QUIET = quiet;
    }
    expect(s.read().split('\n')[0]).toBe(process.execPath);
  });
});
