/**
 * What the project's SessionStart and UserPromptSubmit hooks put in front of
 * the model, measured by running them. They run on a throwaway copy of the
 * project with a temporary HOME, and with background processes stubbed out, so
 * a report changes nothing and leaves nothing running. The commands themselves
 * still execute: this is opt-in (`context report --run-hooks`).
 */

import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { monomindDir } from '../utils/setup-dir.mjs';

export interface HookRun {
  event: 'SessionStart' | 'UserPromptSubmit' | 'PreToolUse';
  name: string;
  /** Chars that reach the model. */
  text: string;
  failed: boolean;
}

/** Claude Code caps hook output at this many characters. */
const HOOK_OUTPUT_CAP = 10_000;

const COPIED = [
  '.claude/settings.json',
  '.claude/helpers',
  '.claude/skills',
  '.claude/commands',
  '.claude/agents',
  '.agents/shared_instructions.md',
  'CLAUDE.md',
  'AGENTS.md',
  '.monomind/config.yaml',
  '.monomind/capabilities.json',
  '.monomind/registry.json',
  '.monomind/agent-runtimes.json',
  '.monomind/budget.json',
  '.monomind/metrics/token-summary.json',
  '.monomind/memory/core.md',
  '.monomind/helpers-version.json',
  '.monomind/knowledge',
];

// Async spawns are how the hooks start background work (self-heal, agent scan,
// dashboard). The sync forms stay: hooks read git with them.
const SPAWN_GUARD = `
const cp = require('node:child_process');
const { EventEmitter } = require('node:events');
const fake = () => Object.assign(new EventEmitter(), {
  pid: 0, stdout: new EventEmitter(), stderr: new EventEmitter(), stdin: null,
  unref() {}, ref() {}, kill() { return false; },
});
cp.spawn = fake;
cp.fork = fake;
cp.exec = cp.execFile = (...args) => {
  const done = args.find((a) => typeof a === 'function');
  if (done) process.nextTick(done, new Error('not started by context report'), '', '');
  return fake();
};
`;

/** Plain stdout reaches the model on these two events; JSON only via additionalContext. */
function modelText(stdout: string): string {
  const trimmed = stdout.trim();
  if (trimmed.startsWith('{')) {
    try {
      const context = JSON.parse(trimmed)?.hookSpecificOutput?.additionalContext;
      return typeof context === 'string' ? context : '';
    } catch {
      /* not JSON after all */
    }
  }
  return stdout.slice(0, HOOK_OUTPUT_CAP);
}

export function runContextHooks(projectDir: string): HookRun[] {
  const settingsFile = path.join(projectDir, '.claude', 'settings.json');
  if (!fs.existsSync(settingsFile)) return [];
  const settings = JSON.parse(fs.readFileSync(settingsFile, 'utf-8'));
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-context-'));
  try {
    // Same basename: generated text names the project after its directory.
    const copy = path.join(scratch, path.basename(path.resolve(projectDir)) || 'project');
    fs.mkdirSync(copy, { recursive: true });
    for (const rel of COPIED) {
      const from = path.join(projectDir, rel);
      if (fs.existsSync(from)) {
        fs.cpSync(from, path.join(copy, rel), { recursive: true, dereference: true });
      }
    }
    // Fresh markers, so rate-limited background jobs are not even due.
    const state = monomindDir(copy);
    fs.mkdirSync(state, { recursive: true });
    // Symlink monograph.db read-only instead of copying a multi-hundred-MB SQLite DB
    // so SessionStart/route/PreToolUse hooks see the real graph.
    const srcGraph = path.join(monomindDir(projectDir), 'monograph.db');
    if (fs.existsSync(srcGraph)) {
      try {
        fs.symlinkSync(srcGraph, path.join(state, 'monograph.db'));
      } catch {
        /* non-fatal */
      }
    }
    for (const marker of ['agent-runtimes-scan.json', 'helpers-heal-check.json']) {
      fs.writeFileSync(path.join(state, marker), JSON.stringify({ ts: Date.now() }));
    }
    fs.writeFileSync(
      path.join(state, 'last-update-check.json'),
      JSON.stringify({ timestamp: new Date().toISOString() }),
    );
    const home = path.join(scratch, 'home');
    fs.mkdirSync(home);
    const guard = path.join(scratch, 'no-spawn.cjs');
    fs.writeFileSync(guard, SPAWN_GUARD);
    const env = {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      ...(settings.env ?? {}),
      HOME: home,
      USERPROFILE: home,
      XDG_DATA_HOME: path.join(home, 'data'),
      XDG_STATE_HOME: path.join(home, 'state'),
      XDG_CONFIG_HOME: path.join(home, 'config'),
      XDG_CACHE_HOME: path.join(home, 'cache'),
      XDG_RUNTIME_DIR: path.join(home, 'run'),
      CLAUDE_PROJECT_DIR: copy,
      NODE_OPTIONS: `--require=${JSON.stringify(guard)}`,
      MONOMIND_MESH_AUTOJOIN: '0',
      MONOMIND_MESH_HUB_START: '0',
      MONOMIND_DASHBOARD_AUTOSTART: '0',
      MONOMIND_CONTROL_NO_SPAWN: '1',
    };
    const runs: HookRun[] = [];
    for (const event of ['SessionStart', 'UserPromptSubmit', 'PreToolUse'] as const) {
      const input = JSON.stringify(
        event === 'PreToolUse'
          ? {
              hook_event_name: event,
              session_id: 'context-report',
              cwd: copy,
              tool_name: 'Grep',
              tool_input: { pattern: 'handleMCPMessage' },
            }
          : {
              hook_event_name: event,
              source: 'startup',
              session_id: 'context-report',
              cwd: copy,
              prompt: 'Fix the failing login test',
            },
      );
      for (const group of settings.hooks?.[event] ?? []) {
        if (event === 'SessionStart' && group.matcher && !/startup|\*/.test(group.matcher))
          continue;
        if (event === 'PreToolUse' && group.matcher && !/Grep|\*/.test(group.matcher))
          continue;
        for (const hook of group.hooks ?? []) {
          if (typeof hook.command !== 'string') continue;
          const result = spawnSync(hook.command, {
            shell: true,
            cwd: copy,
            env,
            input,
            encoding: 'utf-8',
            timeout: 20_000,
          });
          const script = /([\w-]+\.[cm]?js)\b[^\w]*\s*([\w-]*)/.exec(hook.command);
          runs.push({
            event,
            name: script ? `${script[1]} ${script[2]}`.trim() : hook.command.slice(0, 40),
            // The copy's path stands for the project's own.
            text: modelText(result.stdout ?? '')
              .split(copy)
              .join(path.resolve(projectDir)),
            failed: result.status !== 0,
          });
        }
      }
    }
    return runs;
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}
