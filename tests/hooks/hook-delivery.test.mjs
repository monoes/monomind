/**
 * Every registered hook command, run as Claude Code runs it, must print only
 * what its event delivers: plain stdout reaches the model on a few events,
 * JSON additionalContext on a few more, and nothing on the rest. Runs both
 * this repo's .claude/settings.json and the registrations `init` writes.
 */

import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { generateHooksConfig } from '../../packages/@monomind/cli/src/init/settings-generator-hooks.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const require = createRequire(import.meta.url);
const { PLAIN, CONTEXT } = require('../../.claude/helpers/utils/hook-output.cjs');
// Events whose plain stdout is context for the model: anything they print is
// delivered. PreCompact's is delivered too, as compaction instructions, so it
// is checked below.
const ALWAYS_DELIVERED = PLAIN.filter((e) => e !== 'PreCompact');

const repoHooks = JSON.parse(
  fs.readFileSync(path.join(ROOT, '.claude', 'settings.json'), 'utf-8'),
).hooks;
const initHooks = generateHooksConfig({
  preToolUse: true,
  postToolUse: true,
  userPromptSubmit: true,
  sessionStart: true,
  stop: true,
  preCompact: true,
  timeout: 5000,
});

function registrations(hooks) {
  return Object.entries(hooks)
    .filter(([event]) => !ALWAYS_DELIVERED.includes(event))
    .flatMap(([event, groups]) =>
      groups.flatMap((g) => g.hooks.map((h) => [event, g.matcher ?? '', h.command])),
    );
}

const all = [...registrations(repoHooks), ...registrations(initHooks)];
const unique = [...new Map(all.map((r) => [r[0] + r[2], r])).values()];

let project;

beforeAll(() => {
  project = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-delivery-'));
  fs.cpSync(path.join(ROOT, '.claude', 'helpers'), path.join(project, '.claude', 'helpers'), {
    recursive: true,
  });
  fs.mkdirSync(path.join(project, 'src'), { recursive: true });
});

afterAll(() => {
  fs.rmSync(project, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function run(event, matcher, command, env = {}) {
  const tool = matcher.startsWith('Grep') ? 'Grep' : matcher.split('|')[0] || 'Edit';
  const cleanEnv = { ...process.env };
  delete cleanEnv.MONOMIND_SDK_AGENT;
  delete cleanEnv.MONOMIND_HOOK_QUIET;
  return spawnSync('sh', ['-c', command], {
    cwd: project,
    env: { ...cleanEnv, CLAUDE_PROJECT_DIR: project, ...env },
    input: JSON.stringify({
      hook_event_name: event,
      session_id: 'delivery-test',
      tool_name: tool,
      tool_input: { file_path: path.join(project, 'src', 'auth.test.ts'), command: 'ls' },
      agent_type: 'coder',
      trigger: matcher,
    }),
    encoding: 'utf-8',
    timeout: 15000,
  });
}

function expectDeliverable(event, command, stdout) {
  if (!stdout.trim()) return;
  if (event === 'PreCompact') {
    expect(command).toMatch(/compact-(manual|auto)/);
    expect(stdout).toMatch(/^In the summary, keep:/);
    return;
  }
  const out = JSON.parse(stdout);
  if (out.hookSpecificOutput) {
    expect(CONTEXT).toContain(event);
    expect(out.hookSpecificOutput.hookEventName).toBe(event);
  } else {
    expect(out.decision).toBe('block');
  }
}

describe('registered hooks print only deliverable text', () => {
  it.each(unique)('%s %s %s', (event, matcher, command) => {
    const r = run(event, matcher, command, {
      MONOMIND_SUBAGENT_CONTEXT: '1',
      MONOMIND_KG_NUDGE: 'true',
    });
    expect(r.status).toBe(0);
    expectDeliverable(event, command, r.stdout);
  });

  it('delivers the monolean subagent line as additionalContext, only when flagged', () => {
    const [event, matcher, command] = unique.find((r) => r[2].includes('monolean-propagate'));
    fs.mkdirSync(path.join(project, '.monomind'), { recursive: true });
    const env = { MONOLEAN_DEFAULT_MODE: 'full' };
    run('SessionStart', '', `node "${project}/.claude/helpers/monolean-activate.cjs"`, env);
    expect(run(event, matcher, command, env).stdout).toBe('');
    const r = run(event, matcher, command, { ...env, MONOMIND_SUBAGENT_CONTEXT: '1' });
    expect(JSON.parse(r.stdout).hookSpecificOutput.additionalContext).toContain('MONOLEAN MODE');
  });
});

describe('post-edit', () => {
  it('delivers [AFFECTED_TESTS] as one PostToolUse JSON document', () => {
    // hook-handler with a stubbed graph: the module cache is primed by a preload.
    const preload = path.join(project, 'preload.cjs');
    fs.writeFileSync(
      preload,
      `const m = require(${JSON.stringify(path.join(project, '.claude/helpers/utils/monograph.cjs'))});
m._findAffectedTests = () => ['tests/a.test.ts'];
m._isMonographDbCached = () => true;
m._maybeRebuildMonograph = () => console.log('stray library output');\n`,
    );
    const r = spawnSync(
      process.execPath,
      ['-r', preload, path.join(project, '.claude/helpers/hook-handler.cjs'), 'post-edit'],
      {
        cwd: project,
        env: { ...process.env, CLAUDE_PROJECT_DIR: project, MONOMIND_SDK_AGENT: '' },
        input: JSON.stringify({
          hook_event_name: 'PostToolUse',
          session_id: 'post-edit-test',
          tool_input: { file_path: path.join(project, 'src', 'a.txt') },
        }),
        encoding: 'utf-8',
        timeout: 15000,
      },
    );
    expect(JSON.parse(r.stdout).hookSpecificOutput).toEqual({
      hookEventName: 'PostToolUse',
      additionalContext: '[AFFECTED_TESTS] 1 test(s) cover a.txt:\n  · tests/a.test.ts',
    });
    expect(r.stderr).toContain('stray library output');
  });
});
