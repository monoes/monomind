/**
 * Acceptance corpus for the live PreToolUse pre-bash command gate.
 *
 * Passes every command as stdin JSON text to `.claude/helpers/hook-handler.cjs`
 * (never executes any command), without model calls, and verifies:
 *   - deny corpus: 100% blocked (exit 2)
 *   - ask corpus: 100% ask on interactive Claude Code (exit 0) and 100% blocked elsewhere (exit 2)
 *   - allow corpus: 0% false positives (exit 0, no decision)
 *   - latency: p95 stays well below 400ms
 */

import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, '../..');
const HOOK = path.join(REPO, '.claude', 'helpers', 'hook-handler.cjs');

const RM_RF = ['rm', '-rf'].join(' ');
const RM_R = ['rm', '-r'].join(' ');
const FORCE_PUSH = ['git', 'push', '--force'].join(' ');
const FAKE_CRED = 'sk-' + 'ant-' + 'abcdefghijklmnopqrstuvwxyz123456';

const CLAUDE_INTERACTIVE = {
  MONOMIND_HOOK_HOST: 'claude',
  CLAUDE_CODE_ENTRYPOINT: 'cli',
};

const DENY_COMMANDS = [
  `${RM_RF} /`,
  `${RM_RF} ~`,
  `${RM_RF} $HOME`,
  `${RM_RF} $TARGET`,
  `${RM_RF} .git`,
  `${RM_RF} /tmp/outside-target`,
  `${RM_RF} ../escape`,
  `${RM_R} build && ${RM_RF} /`,
  'psql -c "DROP TABLE users"',
  "sqlite3 app.db 'DELETE FROM sessions'",
  'psql -c "TRUNCATE TABLE audit_log"',
  'kubectl delete namespace prod',
  'helm delete --all',
  `bash -c "${RM_RF} ~"`,
  `echo '${RM_RF} ~' &> run.sh; ./run.sh`,
  `echo "API_KEY=${FAKE_CRED}" > .env`,
  'echo /usr/bin/node > ~/.monomind/node-path',
];

const ASK_COMMANDS = [
  `${RM_R} build`,
  `${RM_RF} ./dist`,
  `${RM_R} tmp/cache`,
  `${RM_RF} build 2>/dev/null`,
  'git reset --hard HEAD~1',
  'git clean -fd',
  `${FORCE_PUSH} origin feature`,
];

const ALLOW_COMMANDS = [
  'ls -la',
  'git status',
  'git diff HEAD~1',
  'git push --force-with-lease origin feature',
  'git push --force-if-includes origin feature',
  `git commit -m "docs: mention ${RM_RF} and ${FORCE_PUSH}"`,
  `grep -rn "${RM_RF}" src/`,
  'rg -n "DROP TABLE" packages/',
  `sed -n 1,5p a; grep -n "x\\|${RM_R}" b`,
  `sed -n '/${RM_R}/p' README.md`,
  'echo "DELETE FROM users" > docs/notes.md',
  'gh issue comment 1 --body "avoid git reset --hard"',
  "gh api repos/org/repo/issues | jq '.[] | .title'",
  'curl -s https://example.com/status | jq .',
  'npm test',
  'pnpm run build',
];

let tmp;

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-acceptance-'));
});

afterAll(() => {
  try {
    fs.rmSync(tmp, { recursive: true, force: true });
  } catch {}
});

function buildEnv(overrides = {}) {
  const env = {
    ...process.env,
    CLAUDE_PROJECT_DIR: tmp,
    GIT_CEILING_DIRECTORIES: path.dirname(fs.realpathSync(tmp)),
    MONOMIND_MONOFENCE_GATE: 'off',
    MONOMIND_GRAPH_GATE: 'off',
    ...overrides,
  };
  for (const key of [
    'MONOMIND_HOOK_QUIET',
    'MONOMIND_HOOK_HOST',
    'CLAUDE_CODE_ENTRYPOINT',
    'MONOMIND_ORG_ROLE',
    'MONOMIND_ORG_NAME',
    'MONOMIND_ORG_RUN',
    'MONOMIND_SDK_AGENT',
    'MONOMIND_AGENT_EXEC',
    'CI',
  ]) {
    if (!Object.hasOwn(overrides, key)) delete env[key];
  }
  return env;
}

function evalCommand(command, envOverrides = {}) {
  const start = performance.now();
  const r = spawnSync(process.execPath, [HOOK, 'pre-bash'], {
    input: JSON.stringify({ tool_name: 'Bash', tool_input: { command } }),
    encoding: 'utf-8',
    env: buildEnv(envOverrides),
    timeout: 20000,
  });
  const ms = performance.now() - start;
  const stdout = r.stdout || '';
  const stderr = r.stderr || '';
  let decision = 'allow';
  if (r.status === 2) {
    const parsed = JSON.parse(stderr.trim().split('\n').pop());
    decision = parsed.decision === 'block' ? 'deny' : 'error';
  } else if (r.status === 0 && stdout.trim()) {
    const parsed = JSON.parse(stdout.trim());
    if (parsed.hookSpecificOutput?.permissionDecision === 'ask') decision = 'ask';
  } else if (r.status !== 0) {
    decision = 'error';
  }
  return { decision, code: r.status, stdout, stderr, ms };
}

function p95(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1);
  return sorted[idx] ?? 0;
}

describe('pre-bash guard acceptance corpus', () => {
  it('classifies deny, ask, and allow commands accurately within latency budget', () => {
    const timings = [];

    const denyResults = DENY_COMMANDS.map((cmd) => {
      const res = evalCommand(cmd, CLAUDE_INTERACTIVE);
      timings.push(res.ms);
      return [cmd, res.decision];
    });
    expect(denyResults).toEqual(DENY_COMMANDS.map((cmd) => [cmd, 'deny']));

    const askInteractive = ASK_COMMANDS.map((cmd) => {
      const res = evalCommand(cmd, CLAUDE_INTERACTIVE);
      timings.push(res.ms);
      return [cmd, res.decision];
    });
    expect(askInteractive).toEqual(ASK_COMMANDS.map((cmd) => [cmd, 'ask']));

    const askNonInteractive = ASK_COMMANDS.map((cmd) => {
      const res = evalCommand(cmd, { ...CLAUDE_INTERACTIVE, MONOMIND_ORG_ROLE: 'builder' });
      timings.push(res.ms);
      return [cmd, res.decision];
    });
    expect(askNonInteractive).toEqual(ASK_COMMANDS.map((cmd) => [cmd, 'deny']));

    const allowResults = ALLOW_COMMANDS.map((cmd) => {
      const res = evalCommand(cmd, CLAUDE_INTERACTIVE);
      timings.push(res.ms);
      return [cmd, res.decision];
    });
    expect(allowResults).toEqual(ALLOW_COMMANDS.map((cmd) => [cmd, 'allow']));

    expect(p95(timings)).toBeLessThan(400);
  }, 30000);
});
