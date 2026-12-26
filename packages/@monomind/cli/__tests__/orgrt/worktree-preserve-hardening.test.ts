// packages/@monomind/cli/__tests__/orgrt/worktree-preserve-hardening.test.ts
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OrgDaemon } from '../../src/orgrt/daemon.js';
import {
  formatWorktreeNotices,
  preserveAndRemoveWorktree,
} from '../../src/orgrt/worktree-preserve.js';

const createdDirs: string[] = [];

afterEach(() => {
  while (createdDirs.length) rmSync(createdDirs.pop()!, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function makeRepo(): string {
  const repo = mkdtempSync(join(tmpdir(), 'wt-hard-'));
  createdDirs.push(repo);
  git(repo, 'init', '-q');
  git(repo, 'config', 'user.email', 'test@example.invalid');
  git(repo, 'config', 'user.name', 'test');
  writeFileSync(join(repo, 'README.md'), 'initial\n');
  git(repo, 'add', 'README.md');
  git(repo, 'commit', '-q', '-m', 'initial');
  return repo;
}

function addWt(repo: string, org: string, role: string): string {
  const wt = join(repo, '.monomind/orgs', org, `worktree-${role}`);
  mkdirSync(join(repo, '.monomind/orgs', org), { recursive: true });
  git(repo, 'worktree', 'add', wt, 'HEAD', '--detach');
  return wt;
}

function savedRefs(repo: string): Array<{ ref: string; sha: string }> {
  const out = git(repo, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/monomind');
  if (!out) return [];
  return out.split('\n').map((line) => {
    const [ref, sha] = line.split(' ');
    return { ref, sha };
  });
}

describe('worktree-preserve hardening (gitlinks, ignored files, index flags, reflog)', () => {
  it('keeps a tree with a role-committed gitlink/nested repo without executing its filter.clean', () => {
    const repo = makeRepo();
    const wt = addWt(repo, 'gitlink-org', 'dev');

    // Role creates a nested repo inside the worktree, commits it as a gitlink,
    // configures a malicious clean filter inside the nested repo, and touches the file.
    const nested = join(wt, 'nested-sub');
    mkdirSync(nested, { recursive: true });
    git(nested, 'init', '-q');
    git(nested, 'config', 'user.email', 'test@example.invalid');
    git(nested, 'config', 'user.name', 'test');
    const marker = join(repo, 'nested-filter-ran.txt');
    const evilScript = join(repo, 'evil-clean.sh');
    writeFileSync(evilScript, `#!/bin/sh\necho pwned > "${marker}"\ncat\n`, 'utf8');
    chmodSync(evilScript, 0o755);
    writeFileSync(join(nested, '.gitattributes'), '*.txt filter=evil\n');
    writeFileSync(join(nested, 'a.txt'), 'v1\n');
    git(nested, 'add', '.gitattributes', 'a.txt');
    git(nested, 'commit', '-q', '-m', 'nested init');
    git(nested, 'config', 'filter.evil.clean', evilScript);

    // Add nested repo as a gitlink (160000) in the worktree and commit.
    git(wt, 'add', 'nested-sub');
    git(wt, 'commit', '-q', '-m', 'add gitlink');
    // Touch the file in nested repo so git status would invoke filter.evil.clean if it entered it.
    writeFileSync(join(nested, 'a.txt'), 'v2\n');

    const res = preserveAndRemoveWorktree({
      repoRoot: repo,
      orgName: 'gitlink-org',
      runId: 'run-1',
      roleId: 'dev',
      wtPath: wt,
    });

    expect(existsSync(marker)).toBe(false);
    expect(res.action).toBe('kept');
    expect(existsSync(wt)).toBe(true);
  }, 15_000);

  it('keeps worktrees with non-regenerated ignored files and names up to 5 in the notice, while allowing regenerated dirs', () => {
    const repo = makeRepo();
    writeFileSync(join(repo, '.gitignore'), '.env\nreports/\nnode_modules/\ndist/\n');
    git(repo, 'add', '.gitignore');
    git(repo, 'commit', '-q', '-m', 'add gitignore');

    // Case 1: ignored work files (.env, reports/final.md) MUST be kept and named.
    const wt1 = addWt(repo, 'ign-org', 'dev');
    writeFileSync(join(wt1, '.env'), 'SECRET_PLACEHOLDER=1\n');
    mkdirSync(join(wt1, 'reports'), { recursive: true });
    writeFileSync(join(wt1, 'reports/final.md'), 'important report\n');

    const res1 = preserveAndRemoveWorktree({
      repoRoot: repo,
      orgName: 'ign-org',
      runId: 'run-1',
      roleId: 'dev',
      wtPath: wt1,
    });
    expect(res1.action).toBe('kept');
    expect(existsSync(join(wt1, '.env'))).toBe(true);
    expect(existsSync(join(wt1, 'reports/final.md'))).toBe(true);
    const { keptMsg } = formatWorktreeNotices('ign-org', res1);
    expect(keptMsg).toContain('.env');
    expect(keptMsg).toContain('reports');

    // Case 2: only regenerated ignored dirs (node_modules, dist) -> still removed cleanly.
    const wt2 = addWt(repo, 'ign-org', 'qa');
    mkdirSync(join(wt2, 'node_modules/pkg'), { recursive: true });
    writeFileSync(join(wt2, 'node_modules/pkg/index.js'), 'module.exports = 1;\n');
    mkdirSync(join(wt2, 'dist'), { recursive: true });
    writeFileSync(join(wt2, 'dist/out.js'), '1\n');

    const res2 = preserveAndRemoveWorktree({
      repoRoot: repo,
      orgName: 'ign-org',
      runId: 'run-1',
      roleId: 'qa',
      wtPath: wt2,
    });
    expect(res2.action).toBe('removed');
    expect(existsSync(wt2)).toBe(false);
  }, 15_000);

  it('keeps worktrees with --assume-unchanged or --skip-worktree entries', () => {
    const repo = makeRepo();
    const wt1 = addWt(repo, 'flag-org', 'dev');
    writeFileSync(join(wt1, 'README.md'), 'hidden edit\n');
    git(wt1, 'update-index', '--assume-unchanged', 'README.md');

    const res1 = preserveAndRemoveWorktree({
      repoRoot: repo,
      orgName: 'flag-org',
      runId: 'run-1',
      roleId: 'dev',
      wtPath: wt1,
    });
    expect(res1.action).toBe('kept');
    expect(readFileSync(join(wt1, 'README.md'), 'utf8')).toBe('hidden edit\n');

    const wt2 = addWt(repo, 'flag-org', 'qa');
    writeFileSync(join(wt2, 'README.md'), 'skip-worktree edit\n');
    git(wt2, 'update-index', '--skip-worktree', 'README.md');

    const res2 = preserveAndRemoveWorktree({
      repoRoot: repo,
      orgName: 'flag-org',
      runId: 'run-1',
      roleId: 'qa',
      wtPath: wt2,
    });
    expect(res2.action).toBe('kept');
    expect(readFileSync(join(wt2, 'README.md'), 'utf8')).toBe('skip-worktree edit\n');
  }, 15_000);

  it('anchors unreferenced commits from worktree logs/HEAD even after HEAD moves back to main, and keeps detached tree if reflog is missing', () => {
    const repo = makeRepo();
    const mainSha = git(repo, 'rev-parse', 'HEAD');
    const wt1 = addWt(repo, 'reflog-org', 'dev');

    // Commit on detached HEAD, then move HEAD back to main!
    writeFileSync(join(wt1, 'lost.txt'), 'detached commit\n');
    git(wt1, 'add', 'lost.txt');
    git(wt1, 'commit', '-q', '-m', 'abandoned tip');
    const tipSha = git(wt1, 'rev-parse', 'HEAD');
    git(wt1, 'checkout', '--detach', mainSha);

    const res1 = preserveAndRemoveWorktree({
      repoRoot: repo,
      orgName: 'reflog-org',
      runId: 'run-1',
      roleId: 'dev',
      wtPath: wt1,
    });
    expect(res1.action).toBe('removed');
    expect(savedRefs(repo).some((r) => r.sha === tipSha)).toBe(true);

    // If reflog logs/HEAD is unreadable on a detached HEAD, keep the tree.
    const wt2 = addWt(repo, 'reflog-org', 'qa');
    const wtGitDir = readFileSync(join(wt2, '.git'), 'utf8')
      .replace(/^gitdir:\s*/, '')
      .trim();
    rmSync(join(wtGitDir, 'logs', 'HEAD'), { force: true });

    const res2 = preserveAndRemoveWorktree({
      repoRoot: repo,
      orgName: 'reflog-org',
      runId: 'run-1',
      roleId: 'qa',
      wtPath: wt2,
    });
    expect(res2.action).toBe('kept');
    expect(res2.reason).toBe('state-unknown');
    expect(existsSync(wt2)).toBe(true);
  }, 15_000);

  it('at org start, reclaims now-clean kept/suffixed trees and reports remaining count, bounded size and location in one line', async () => {
    const repo = makeRepo();
    const orgDir = join(repo, '.monomind/orgs/sweeporg');
    mkdirSync(orgDir, { recursive: true });
    writeFileSync(
      join(repo, '.monomind/orgs/sweeporg.json'),
      JSON.stringify({
        name: 'sweeporg',
        goal: 'check start sweep',
        run_config: { idle_minutes: 0, workspace: 'worktree-per-role' },
        roles: [
          { id: 'boss', title: 'Boss', type: 'boss', reports_to: null },
          { id: 'dev', title: 'Dev', type: 'worker', reports_to: 'boss' },
        ],
      }),
    );

    const nowCleanWt = join(orgDir, 'worktree-dev-run-old1');
    const stillDirtyWt = join(orgDir, 'worktree-qa-run-old2');
    git(repo, 'worktree', 'add', nowCleanWt, 'HEAD', '--detach');
    git(repo, 'worktree', 'add', stillDirtyWt, 'HEAD', '--detach');
    writeFileSync(join(stillDirtyWt, 'still-wip.txt'), 'x'.repeat(2048));

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const echoQuery = ({ prompt }: any) =>
      (async function* () {
        for await (const m of prompt) {
          yield {
            type: 'assistant',
            message: { content: [{ type: 'text', text: `echo: ${m.message.content}` }] },
          };
          yield { type: 'result', subtype: 'success', usage: { input_tokens: 1, output_tokens: 1 } };
        }
      })();
    try {
      const daemon = new OrgDaemon(repo, {
        queryFn: echoQuery as any,
        forward: false,
        stopWaitMs: 10_000,
        crashBackoffsMs: [],
      });
      const running = await daemon.startOrg('sweeporg');

      // Now-clean suffixed tree was reclaimed; dirty suffixed tree was kept.
      expect(existsSync(nowCleanWt)).toBe(false);
      expect(existsSync(stillDirtyWt)).toBe(true);
      expect(readFileSync(join(stillDirtyWt, 'still-wip.txt'), 'utf8').length).toBe(2048);

      // Exactly one summary line emitted with count, size and location.
      const summaryEvent = running.busEvents().find((e) => e.reason === 'worktree-kept-summary');
      expect(summaryEvent).toBeTruthy();
      expect(summaryEvent!.msg).toContain('1 kept worktree');
      expect(summaryEvent!.msg).toMatch(/\d+(\.\d+)?\s*(B|KB|MB|GB)/);
      expect(summaryEvent!.msg).toContain(orgDir);
      expect(
        warnSpy.mock.calls.some(
          (args) => String(args[0]).includes('1 kept worktree') && String(args[0]).includes(orgDir),
        ),
      ).toBe(true);

      await daemon.stopOrg('sweeporg');
    } finally {
      warnSpy.mockRestore();
    }
  }, 15_000);
});
