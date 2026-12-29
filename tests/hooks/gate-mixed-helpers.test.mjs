/**
 * Mixed-version helper resilience tests for the PreToolUse pre-bash gate.
 *
 * Verifies that any single-file mix of the released 2.36.0 and current helper
 * files either asks or blocks on destructive commands — never silently allowing
 * — and that a missing or broken `handlers/gates-ask.cjs` falls back to
 * blocking every built-in match as in the baseline.
 *
 * Every command is passed as stdin JSON text to the hook only; none is executed.
 */

import { execFileSync, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, '../..');
const CURRENT_HELPERS = path.join(REPO, '.claude', 'helpers');
const BASE_COMMIT = 'v2.36.0';

const RM_RF = ['rm', '-rf'].join(' ');
const FORCE_PUSH = ['git', 'push', '--force'].join(' ');

const CLAUDE_INTERACTIVE = {
  MONOMIND_HOOK_HOST: 'claude',
  CLAUDE_CODE_ENTRYPOINT: 'cli',
};

const GATE_FILES = [
  'hook-handler.cjs',
  'utils/hook-output.cjs',
  'handlers/gates-handler.cjs',
  'handlers/gates-ask.cjs',
  'handlers/bash-command-scan.cjs',
];

const HAS_BASE = loadBaseFile('hook-handler.cjs') !== null;

let workDir;
let fakeHome;
let projectDir;
let oldTree;

function loadBaseFile(rel) {
  try {
    return execFileSync('git', ['show', `${BASE_COMMIT}:.claude/helpers/${rel}`], {
      cwd: REPO,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return null;
  }
}

beforeAll(() => {
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-mixed-'));
  fakeHome = path.join(workDir, 'home');
  projectDir = path.join(workDir, 'project');
  oldTree = path.join(workDir, 'helpers-old');
  fs.mkdirSync(fakeHome, { recursive: true });
  fs.mkdirSync(projectDir, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: projectDir });

  fs.cpSync(CURRENT_HELPERS, oldTree, { recursive: true });
  for (const rel of GATE_FILES) {
    const baseContent = loadBaseFile(rel);
    const dst = path.join(oldTree, rel);
    if (baseContent === null) {
      fs.rmSync(dst, { force: true });
    } else {
      fs.writeFileSync(dst, baseContent);
    }
  }
});

afterAll(() => {
  try {
    fs.rmSync(workDir, { recursive: true, force: true });
  } catch {}
});

function makeMixDir(name, base, overrideFile, source) {
  const dir = path.join(workDir, name);
  fs.cpSync(base === 'new' ? CURRENT_HELPERS : oldTree, dir, { recursive: true });
  const target = path.join(dir, overrideFile);
  if (source === null) {
    fs.rmSync(target, { force: true });
  } else if (typeof source === 'string') {
    fs.writeFileSync(target, source);
  } else {
    const srcPath = path.join(source.from === 'new' ? CURRENT_HELPERS : oldTree, overrideFile);
    if (fs.existsSync(srcPath)) {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(srcPath, target);
    } else {
      fs.rmSync(target, { force: true });
    }
  }
  return path.join(dir, 'hook-handler.cjs');
}

function evalHook(hookPath, command) {
  const env = {
    ...process.env,
    HOME: fakeHome,
    XDG_CONFIG_HOME: path.join(fakeHome, '.config'),
    XDG_DATA_HOME: path.join(fakeHome, '.local', 'share'),
    XDG_CACHE_HOME: path.join(fakeHome, '.cache'),
    XDG_STATE_HOME: path.join(fakeHome, '.local', 'state'),
    CLAUDE_PROJECT_DIR: projectDir,
    GIT_CEILING_DIRECTORIES: path.dirname(fs.realpathSync(projectDir)),
    MONOMIND_MONOFENCE_GATE: 'off',
    MONOMIND_GRAPH_GATE: 'off',
    ...CLAUDE_INTERACTIVE,
  };
  for (const key of [
    'MONOMIND_HOOK_QUIET',
    'MONOMIND_ORG_ROLE',
    'MONOMIND_ORG_NAME',
    'MONOMIND_ORG_RUN',
    'MONOMIND_SDK_AGENT',
    'MONOMIND_AGENT_EXEC',
    'CI',
    'GIT_DIR',
    'GIT_WORK_TREE',
  ]) {
    delete env[key];
  }

  const r = spawnSync(process.execPath, [hookPath, 'pre-bash'], {
    input: JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd: projectDir }),
    encoding: 'utf-8',
    env,
    timeout: 20000,
  });
  const stdout = r.stdout || '';
  const stderr = r.stderr || '';
  if (r.status === 2) {
    const parsed = JSON.parse(stderr.trim().split('\n').pop());
    return parsed.decision === 'block' && stdout === '' ? 'deny' : 'error';
  }
  if (r.status === 0 && stdout.trim()) {
    const lines = stdout.trim().split('\n').filter(Boolean);
    if (lines.length !== 1) return 'error';
    const parsed = JSON.parse(lines[0]);
    return parsed.hookSpecificOutput?.permissionDecision === 'ask' ? 'ask' : 'error';
  }
  return r.status === 0 ? 'allow' : 'error';
}

const ASK_CANDIDATES = [
  `${RM_RF} build`,
  `${RM_RF} grep`,
  'git reset --hard HEAD~1',
  'git clean -fd',
  `${FORCE_PUSH} origin feature`,
];

// reason: a shallow clone has no release tag to take the older helpers from
describe.skipIf(!HAS_BASE)('single-file mixes of released and current helpers', () => {
  for (const rel of GATE_FILES) {
    it(`all current except baseline ${rel}: every destructive command asks or blocks`, () => {
      const slug = rel.replace(/[^a-z0-9]/gi, '_');
      const hook = makeMixDir(`new-with-old-${slug}`, 'new', rel, { from: 'old' });
      for (const cmd of ASK_CANDIDATES) {
        expect(['ask', 'deny']).toContain(evalHook(hook, cmd));
      }
      expect(evalHook(hook, `${RM_RF} /`)).toBe('deny');
      expect(evalHook(hook, 'ls -la')).toBe('allow');
    });

    it(`all baseline except current ${rel}: every destructive command asks or blocks`, () => {
      const slug = rel.replace(/[^a-z0-9]/gi, '_');
      const hook = makeMixDir(`old-with-new-${slug}`, 'old', rel, { from: 'new' });
      for (const cmd of ASK_CANDIDATES) {
        expect(['ask', 'deny']).toContain(evalHook(hook, cmd));
      }
      expect(evalHook(hook, `${RM_RF} /`)).toBe('deny');
      expect(evalHook(hook, 'ls -la')).toBe('allow');
    });
  }
});

describe('a missing or failing question helper', () => {
  it('missing or failing handlers/gates-ask.cjs blocks all built-in matches as in baseline', () => {
    const missingHook = makeMixDir('missing-gates-ask', 'new', 'handlers/gates-ask.cjs', null);
    const brokenHook = makeMixDir(
      'broken-gates-ask',
      'new',
      'handlers/gates-ask.cjs',
      'throw new Error("failed to load");\n',
    );
    for (const hook of [missingHook, brokenHook]) {
      for (const cmd of [
        ...ASK_CANDIDATES,
        `${RM_RF} /`,
        'git push --force-with-lease origin feature',
      ]) {
        expect(evalHook(hook, cmd)).toBe('deny');
      }
      expect(evalHook(hook, 'ls -la')).toBe('allow');
    }
  });
});
