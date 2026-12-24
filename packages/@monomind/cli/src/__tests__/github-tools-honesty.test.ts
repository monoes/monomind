/**
 * The github_* MCP tools must not report a GitHub effect that did not happen:
 * with `gh` absent, failing or unauthenticated, every mutation returns
 * success:false with a reason and a fix, leaves the local store alone, and
 * every read that falls back says it is not GitHub state.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

type Mode = 'ok' | 'absent' | 'failing' | 'unauthenticated' | 'timeout';
const state = vi.hoisted(() => ({ mode: 'ok' as string, calls: [] as string[][] }));

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  execFileSync: vi.fn((cmd: string, args: string[] = []) => {
    state.calls.push([cmd, ...args]);
    if (cmd === 'git') {
      if (args[0] === 'rev-list') return '42';
      if (args[0] === 'rev-parse') return 'feature';
      if (args[0] === 'remote') return 'git@github.com:o/r.git';
      if (args[0] === 'branch') return '  main\n* feature\n  remotes/origin/main\n';
      if (args[0] === 'shortlog') return '    5\tAnn\n    1\tBo\n';
      if (args[0] === 'tag') return 'v2\nv1\n';
      return '';
    }
    const mode = state.mode as Mode;
    if (mode === 'absent')
      throw Object.assign(new Error('spawnSync gh ENOENT'), { code: 'ENOENT' });
    if (args[0] === '--version') return 'gh version 2.0.0';
    if (mode === 'failing') {
      throw Object.assign(new Error('Command failed'), { stderr: 'HTTP 422: protected branch' });
    }
    if (mode === 'unauthenticated') {
      throw Object.assign(new Error('Command failed'), {
        stderr: 'To get started with GitHub CLI, please run:  gh auth login',
      });
    }
    if (mode === 'timeout') throw Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' });
    if (args[1] === 'list') return '[{"number":1}]';
    if (args[1] === 'create') return 'https://github.com/o/r/pull/9';
    return '';
  }),
}));

const { githubTools } = await import('../mcp-tools/github-tools.js');

type Result = Record<string, unknown>;
const call = async (name: string, input: Record<string, unknown>): Promise<Result> =>
  (await githubTools.find((t) => t.name === name)!.handler(input)) as Result;

const SEED = JSON.stringify({
  repos: {},
  prs: { 'pr-1': { id: 'pr-1', number: 5, title: 't', status: 'open', branch: 'b' } },
  issues: { 'issue-5': { id: 'issue-5', title: 't', status: 'open', labels: [] } },
  version: '3.0.0',
});

let cwd: string;
let storePath: string;
let previousCwd: string | undefined;

// One directory for the whole file; each test rewrites the seeded store.
beforeAll(() => {
  cwd = mkdtempSync(join(tmpdir(), 'gh-honesty-'));
  previousCwd = process.env.MONOMIND_CWD;
  process.env.MONOMIND_CWD = cwd;
  mkdirSync(join(cwd, '.monomind', 'github'), { recursive: true });
  storePath = join(cwd, '.monomind', 'github', 'store.json');
});

beforeEach(() => {
  writeFileSync(storePath, SEED);
  state.calls = [];
});

afterAll(() => {
  if (previousCwd === undefined) delete process.env.MONOMIND_CWD;
  else process.env.MONOMIND_CWD = previousCwd;
});

const MUTATIONS: [string, Record<string, unknown>][] = [
  ['github_pr_manage', { action: 'create', title: 'x', body: 'y' }],
  ['github_pr_manage', { action: 'merge', prNumber: 5 }],
  ['github_pr_manage', { action: 'close', prNumber: 5 }],
  ['github_issue_track', { action: 'create', title: 'x' }],
  ['github_issue_track', { action: 'update', issueNumber: 5, title: 'new' }],
  ['github_issue_track', { action: 'update', issueNumber: 5, labels: ['bug'] }],
  ['github_issue_track', { action: 'close', issueNumber: 5 }],
  ['github_workflow', { action: 'trigger', workflowId: 'ci.yml' }],
  ['github_workflow', { action: 'cancel', workflowId: '123' }],
];

describe.each(['absent', 'failing', 'unauthenticated'])('gh %s', (mode) => {
  beforeEach(() => {
    state.mode = mode;
  });

  it.each(MUTATIONS)('%s %o fails and leaves the store alone', async (name, input) => {
    const result = await call(name, input);
    expect(result.success).toBe(false);
    expect(result.changed).toBe(false);
    expect(String(result.error)).toContain('GitHub was not changed');
    const fix = String(result.fix);
    if (mode === 'absent') expect(fix).toContain('https://cli.github.com');
    if (mode === 'unauthenticated') expect(fix).toContain('gh auth login');
    if (mode === 'failing') {
      expect(String(result.error)).toContain('HTTP 422');
      expect(fix).toMatch(/gh (pr|issue|workflow|run) /);
    }
    expect(readFileSync(storePath, 'utf-8')).toBe(SEED);
  });

  it.each([
    ['github_pr_manage', 'pullRequests'],
    ['github_issue_track', 'issues'],
  ])('%s list says the local data is not GitHub state', async (name, key) => {
    const result = await call(name, { action: 'list' });
    expect(result.source).toBe('local-store');
    expect(String(result.warning)).toMatch(/^NOT GITHUB DATA/);
    expect(Object.keys(result)[1]).toBe('warning');
    expect(result[key]).toHaveLength(1);
    expect(result).not.toHaveProperty('open');
  });

  it('workflow list and status report the failure, not an unknown action', async () => {
    for (const input of [{ action: 'list' }, { action: 'status', workflowId: '123' }]) {
      const result = await call('github_workflow', input);
      expect(result.success).toBe(false);
      expect(String(result.error)).not.toContain('Unknown action');
      expect(result.fix).toBeTruthy();
    }
  });

  it('pr review fails with a fix', async () => {
    const result = await call('github_pr_manage', { action: 'review', prNumber: 5 });
    expect(result.success).toBe(false);
    expect(result.fix).toBeTruthy();
  });

  it('repo analyze does not report zero open issues it could not read', async () => {
    const result = await call('github_repo_analyze', {});
    const metrics = result.metrics as Result;
    expect(metrics.openIssues).toBeNull();
    expect(metrics.openPRs).toBeNull();
    expect(String(result.warning)).toContain('GitHub');
  });

  it('release metrics are labelled as local git tags', async () => {
    const result = await call('github_metrics', { metric: 'releases' });
    expect(result.releasesSource).toBe('local-git-tags');
    expect(String(result.warning)).toContain('not GitHub releases');
    expect(result.releases).toEqual([{ tagName: 'v2' }, { tagName: 'v1' }]);
  });
});

describe('gh working or slow', () => {
  beforeEach(() => {
    state.mode = 'ok';
  });
  const ghCall = () => state.calls.find((c) => c[0] === 'gh')!;

  it('reports a real mutation and does not write the local store', async () => {
    const result = await call('github_pr_manage', { action: 'create', title: 'x' });
    expect(result).toMatchObject({ success: true, url: 'https://github.com/o/r/pull/9' });
    expect(readFileSync(storePath, 'utf-8')).toBe(SEED);
  });

  it('acts on the repository the caller named', async () => {
    await call('github_pr_manage', { action: 'merge', prNumber: 5, owner: 'me', repo: 'other' });
    expect(ghCall()).toEqual(['gh', 'pr', 'merge', '5', '--merge', '--repo', 'me/other']);
  });

  it('refuses a mutation when only half of owner/repo is given', async () => {
    const result = await call('github_pr_manage', { action: 'merge', prNumber: 5, repo: 'other' });
    expect(result.success).toBe(false);
    expect(state.calls.some((c) => c[0] === 'gh')).toBe(false);
  });

  it('sends every requested issue field to gh', async () => {
    await call('github_issue_track', {
      action: 'update',
      issueNumber: 5,
      body: 'b',
      assignees: ['ann'],
    });
    expect(ghCall()).toEqual(['gh', 'issue', 'edit', '5', '--body', 'b', '--add-assignee', 'ann']);
    state.calls = [];
    await call('github_issue_track', { action: 'create', title: 'x', assignees: ['ann'] });
    expect(ghCall().slice(-2)).toEqual(['--assignee', 'ann']);
  });

  it('fails an update that would change nothing', async () => {
    const result = await call('github_issue_track', { action: 'update', issueNumber: 5 });
    expect(result).toMatchObject({ success: false, changed: false });
  });

  it('says the outcome is unknown when gh times out', async () => {
    state.mode = 'timeout';
    const result = await call('github_pr_manage', { action: 'merge', prNumber: 5 });
    expect(result).toMatchObject({ success: false, changed: 'unknown' });
    expect(String(result.fix)).toContain('gh pr view 5');
  });

  it('computes branch and contributor counts without a shell pipe', async () => {
    const result = await call('github_metrics', {});
    expect(result.branches).toEqual({ total: 3, current: 'feature' });
    expect((result.contributors as Result).total).toBe(2);
    expect(state.calls.flat()).not.toContain('|');
  });

  it('passes the jq filter to gh without literal quotes', async () => {
    await call('github_repo_analyze', {});
    expect(state.calls.flat()).toContain('length');
    expect(state.calls.flat()).not.toContain("'length'");
  });

  it('does not claim traffic metrics it never fetches', async () => {
    expect((await call('github_metrics', { metric: 'traffic' })).success).toBe(false);
    expect(existsSync(storePath)).toBe(true);
  });
});
