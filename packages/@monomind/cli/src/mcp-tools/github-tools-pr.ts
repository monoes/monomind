/**
 * GitHub MCP Tools — PR management and issue tracking.
 * Extracted from github-tools.ts.
 */

import {
  gh,
  invalid,
  loadGitHubStore,
  notChanged,
  repoArgs,
  run,
  safeGitHubNumber,
} from './github-tools-store.js';
import type { MCPTool } from './types.js';

/**
 * A list that could not be read from GitHub. The local file only holds records
 * older versions wrote when gh was missing, so it is never counted as state.
 */
function localList(key: 'pullRequests' | 'issues', records: unknown[], reason: string) {
  return {
    success: true,
    warning: `NOT GITHUB DATA (${reason}). These are local records from earlier monomind versions; they may never have existed on GitHub.`,
    source: 'local-store',
    [key]: records,
    total: records.length,
  };
}

/** `gh <noun> list`, or the labelled local fallback. */
function list(
  key: 'pullRequests' | 'issues',
  args: string[],
  local: () => unknown[],
): Record<string, unknown> {
  const result = gh(args);
  if (!result.ok) return localList(key, local(), `${result.reason}. ${result.fix}`);
  try {
    const rows = JSON.parse(result.stdout) as unknown[];
    return { success: true, _real: true, source: 'gh-cli', [key]: rows, total: rows.length };
  } catch {
    return localList(key, local(), 'gh returned output that is not JSON');
  }
}

export const githubPrManageTool: MCPTool = {
  name: 'github_pr_manage',
  description: 'Manage pull requests',
  category: 'github',
  inputSchema: {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: ['list', 'create', 'review', 'merge', 'close'],
        description: 'Action to perform',
      },
      owner: { type: 'string', description: 'Repository owner' },
      repo: { type: 'string', description: 'Repository name' },
      prNumber: { type: 'number', description: 'PR number' },
      title: { type: 'string', description: 'PR title' },
      branch: { type: 'string', description: 'Source branch' },
      baseBranch: { type: 'string', description: 'Target branch' },
      body: { type: 'string', description: 'PR description' },
    },
  },
  handler: async (input) => {
    const action = (input.action as string) || 'list';
    const repo = repoArgs(input);
    if (typeof repo === 'string') return invalid(action, repo);

    if (action === 'list') {
      return list(
        'pullRequests',
        [
          'pr',
          'list',
          '--state',
          'all',
          '--limit',
          '20',
          '--json',
          'number,title,state,headRefName,createdAt',
          ...repo,
        ],
        () => Object.values(loadGitHubStore().prs),
      );
    }

    if (action === 'create') {
      const cap = (s: string, max: number) => (s.length > max ? s.slice(0, max) : s);
      const title = cap((input.title as string) || 'New PR', 256);
      const headBranch = cap(
        (input.branch as string) || run('git rev-parse --abbrev-ref HEAD') || 'feature',
        256,
      );
      const baseBranch = cap((input.baseBranch as string) || 'main', 256);
      const body = cap((input.body as string) || '', 64 * 1024);
      const result = gh([
        'pr',
        'create',
        '--title',
        title,
        '--base',
        baseBranch,
        '--head',
        headBranch,
        '--body',
        body,
        ...repo,
      ]);
      if (!result.ok) return notChanged('create', result, `gh pr list --head ${headBranch}`);
      return { success: true, _real: true, action: 'created', url: result.stdout };
    }

    if (action !== 'review' && action !== 'merge' && action !== 'close') {
      return { success: false, error: `Unknown action: ${action}` };
    }
    const prNumber = safeGitHubNumber(input.prNumber);
    if (!prNumber) {
      return invalid(action, `prNumber is required and must be a positive integer for ${action}.`);
    }

    if (action === 'review') {
      // Reads the PR for review; submits no review.
      const result = gh([
        'pr',
        'view',
        String(prNumber),
        '--json',
        'number,title,state,body,additions,deletions,changedFiles,reviews,mergeable,statusCheckRollup',
        ...repo,
      ]);
      if (!result.ok) {
        return {
          success: false,
          error: `Could not read the PR: ${result.reason}`,
          fix: result.fix,
        };
      }
      try {
        return {
          success: true,
          _real: true,
          action: 'review',
          note: 'Read only: no review was submitted to GitHub.',
          pullRequest: JSON.parse(result.stdout),
        };
      } catch {
        return { success: false, error: 'gh returned output that is not JSON' };
      }
    }

    const result = gh([
      'pr',
      action,
      String(prNumber),
      ...(action === 'merge' ? ['--merge'] : []),
      ...repo,
    ]);
    if (!result.ok) return notChanged(action, result, `gh pr view ${prNumber}`);
    const stamp = new Date().toISOString();
    return action === 'merge'
      ? { success: true, _real: true, action: 'merged', prNumber, mergedAt: stamp }
      : { success: true, _real: true, action: 'closed', prNumber, closedAt: stamp };
  },
};

export const githubIssueTrackTool: MCPTool = {
  name: 'github_issue_track',
  description: 'Track and manage issues',
  category: 'github',
  inputSchema: {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: ['list', 'create', 'update', 'close'],
        description: 'Action to perform',
      },
      owner: { type: 'string', description: 'Repository owner' },
      repo: { type: 'string', description: 'Repository name' },
      issueNumber: { type: 'number', description: 'Issue number' },
      title: { type: 'string', description: 'Issue title' },
      body: { type: 'string', description: 'Issue body' },
      labels: { type: 'array', items: { type: 'string' }, description: 'Issue labels' },
      assignees: { type: 'array', items: { type: 'string' }, description: 'Assignees' },
    },
  },
  handler: async (input) => {
    const action = (input.action as string) || 'list';
    const repo = repoArgs(input);
    if (typeof repo === 'string') return invalid(action, repo);

    if (action === 'list') {
      return list(
        'issues',
        [
          'issue',
          'list',
          '--state',
          'all',
          '--limit',
          '20',
          '--json',
          'number,title,state,labels,createdAt',
          ...repo,
        ],
        () => Object.values(loadGitHubStore().issues),
      );
    }

    // Caps keep a client from inflating the argument list.
    const cap = (s: string, max: number) => (s.length > max ? s.slice(0, max) : s);
    const names = (raw: unknown) =>
      Array.isArray(raw) ? raw.slice(0, 20).map((v) => cap(String(v), 128)) : [];
    const title = input.title ? cap(input.title as string, 256) : '';
    const body = input.body ? cap(input.body as string, 64 * 1024) : '';
    const labels = names(input.labels).join(',');
    const assignees = names(input.assignees).join(',');

    if (action === 'create') {
      const args = ['issue', 'create', '--title', title || 'New Issue', '--body', body];
      if (labels) args.push('--label', labels);
      if (assignees) args.push('--assignee', assignees);
      const result = gh([...args, ...repo]);
      if (!result.ok) return notChanged('create', result, 'gh issue list');
      return { success: true, _real: true, action: 'created', url: result.stdout };
    }

    if (action !== 'update' && action !== 'close') {
      return { success: false, error: `Unknown action: ${action}` };
    }
    const issueNumber = safeGitHubNumber(input.issueNumber);
    if (!issueNumber) {
      return invalid(
        action,
        `issueNumber is required and must be a positive integer for ${action}.`,
      );
    }

    const args = ['issue', action === 'update' ? 'edit' : 'close', String(issueNumber)];
    if (action === 'update') {
      if (title) args.push('--title', title);
      if (body) args.push('--body', body);
      if (labels) args.push('--add-label', labels);
      if (assignees) args.push('--add-assignee', assignees);
      if (args.length === 3) {
        return invalid(action, 'update needs a title, body, labels or assignees.');
      }
    }
    const result = gh([...args, ...repo]);
    if (!result.ok) return notChanged(action, result, `gh issue view ${issueNumber}`);
    return action === 'update'
      ? { success: true, _real: true, action: 'updated', issueNumber }
      : {
          success: true,
          _real: true,
          action: 'closed',
          issueNumber,
          closedAt: new Date().toISOString(),
        };
  },
};
