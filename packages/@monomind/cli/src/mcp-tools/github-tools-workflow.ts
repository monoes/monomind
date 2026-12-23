/**
 * GitHub MCP Tools — GitHub Actions workflow management.
 * Extracted from github-tools.ts.
 */

import { gh, invalid, notChanged, repoArgs } from './github-tools-store.js';
import type { MCPTool } from './types.js';

/** Run a `gh ... --json` read, or say why there is nothing to show. */
function read(key: string, args: string[]) {
  const result = gh(args);
  if (!result.ok) {
    return {
      success: false,
      error: `Could not read from GitHub: ${result.reason}`,
      fix: result.fix,
    };
  }
  try {
    return { success: true, _real: true, [key]: JSON.parse(result.stdout) };
  } catch {
    return { success: false, error: 'gh returned output that is not JSON' };
  }
}

export const githubWorkflowTool: MCPTool = {
  name: 'github_workflow',
  description: 'Manage GitHub Actions workflows',
  category: 'github',
  inputSchema: {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: ['list', 'trigger', 'status', 'cancel'],
        description: 'Action to perform',
      },
      owner: { type: 'string', description: 'Repository owner' },
      repo: { type: 'string', description: 'Repository name' },
      workflowId: { type: 'string', description: 'Workflow ID or name' },
      ref: { type: 'string', description: 'Branch or tag ref' },
    },
  },
  handler: async (input) => {
    const action = (input.action as string) || 'list';
    const repo = repoArgs(input);
    if (typeof repo === 'string') return invalid(action, repo);
    const workflowId = input.workflowId as string | undefined;

    if (action === 'list') {
      return read('runs', [
        'run',
        'list',
        '--limit',
        '10',
        '--json',
        'databaseId,displayTitle,status,conclusion,headBranch,createdAt',
        ...repo,
      ]);
    }

    if (action === 'status') {
      if (workflowId) {
        const fields = 'databaseId,displayTitle,status,conclusion,jobs';
        return read('run', ['run', 'view', workflowId, '--json', fields, ...repo]);
      }
      const fields = 'databaseId,displayTitle,status,conclusion';
      return read('recentRuns', ['run', 'list', '--limit', '5', '--json', fields, ...repo]);
    }

    if (action === 'trigger') {
      if (!workflowId) return invalid(action, 'workflowId is required to trigger a workflow.');
      const ref = (input.ref as string) || 'main';
      const result = gh(['workflow', 'run', workflowId, '--ref', ref, ...repo]);
      if (!result.ok) return notChanged(action, result, `gh run list --workflow ${workflowId}`);
      return { success: true, _real: true, action: 'triggered', workflowId, ref };
    }

    if (action === 'cancel') {
      if (!workflowId) return invalid(action, 'workflowId (run ID) is required to cancel.');
      const result = gh(['run', 'cancel', workflowId, ...repo]);
      if (!result.ok) return notChanged(action, result, `gh run view ${workflowId}`);
      return { success: true, _real: true, action: 'cancelled', runId: workflowId };
    }

    return { success: false, error: `Unknown action: ${action}` };
  },
};
