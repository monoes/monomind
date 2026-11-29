import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

// init-workspace.ts imports the whole init pipeline; only its path helpers are under test.
vi.mock('../src/init/index.js', () => ({ executeInit: vi.fn() }));
vi.mock('../src/init/resolve-options.js', () => ({ resolveInitOptions: vi.fn() }));
vi.mock('../src/commands/init-action.js', () => ({ isInitialized: vi.fn() }));
import { claudeProjectDir, claudeProjectSlug } from '../src/commands/init-workspace.js';
import { claudeProjectDir as collectorProjectDir } from '../src/ui/collector-helpers.mjs';
import { pathToSlug } from '../src/ui/server-slug.mjs';

// Claude Code names ~/.claude/projects/<dir> by turning every
// non-alphanumeric character of the project path into '-'.
describe('Claude project-dir encoding', () => {
  const saved = process.env.CLAUDE_CONFIG_DIR;
  afterEach(() => {
    if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = saved;
  });

  it('encodes dots and underscores like slashes', () => {
    delete process.env.CLAUDE_CONFIG_DIR;
    expect(claudeProjectSlug('/home/u/.monoagent/ws_1')).toBe('-home-u--monoagent-ws-1');
    expect(pathToSlug('/home/u/.monoagent/ws_1')).toBe('-home-u--monoagent-ws-1');
    expect(pathToSlug('C:\\Users\\x')).toBe('C--Users-x');
    expect(collectorProjectDir('/home/u/.monoagent/ws_1')).toBe(
      path.join(os.homedir(), '.claude', 'projects', '-home-u--monoagent-ws-1'),
    );
    expect(claudeProjectDir('/home/u/.monoagent/ws_1', '/h')).toBe(
      path.join('/h', '.claude', 'projects', '-home-u--monoagent-ws-1'),
    );
  });

  it('honours CLAUDE_CONFIG_DIR', () => {
    process.env.CLAUDE_CONFIG_DIR = '/x/cfg';
    expect(collectorProjectDir('/a/b.c')).toBe(path.join('/x/cfg', 'projects', '-a-b-c'));
    expect(claudeProjectDir('/a/b.c')).toBe(path.join('/x/cfg', 'projects', '-a-b-c'));
  });
});
