/**
 * `init upgrade --settings` on a settings.json written by 2.16.2: the fixture
 * is that version's generator output (DEFAULT_INIT_OPTIONS). It lacks the
 * PreToolUse Task|Agent pre-agent hook and writes every timeout in
 * milliseconds, which Claude Code reads as seconds.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  type HooksByEvent,
  mergeMonomindHooks,
  missingMonomindHooks,
  monomindHookId,
  msTimeoutHooks,
} from '../src/init/hook-settings.js';
import { generateSettings } from '../src/init/settings-generator.js';
import { DEFAULT_INIT_OPTIONS } from '../src/init/types.js';
import { executeUpgrade } from '../src/init/upgrade.js';

const FIXTURE = join(
  dirname(fileURLToPath(import.meta.url)),
  'fixtures',
  'settings',
  'settings-2.16.2.json',
);
const USER_HOOK = { type: 'command', command: 'npx prettier --check .', timeout: 9000 };
const reference = () =>
  (generateSettings(DEFAULT_INIT_OPTIONS) as { hooks: HooksByEvent }).hooks;

function oldSettings(): { hooks: HooksByEvent } & Record<string, unknown> {
  const s = JSON.parse(readFileSync(FIXTURE, 'utf-8'));
  s.hooks.PreToolUse[0].hooks.push({ ...USER_HOOK });
  s.hooks.PostToolUse.push({ matcher: 'Read', hooks: [{ type: 'command', command: 'echo read' }] });
  return s;
}

function allEntries(hooks: HooksByEvent) {
  return Object.values(hooks).flatMap((groups) => groups.flatMap((g) => g.hooks ?? []));
}

describe('monomindHookId', () => {
  it('gives the same id to one hook written by different versions', () => {
    expect(monomindHookId('node .claude/helpers/hook-handler.cjs route')).toBe(
      'hook-handler.cjs route',
    );
    expect(
      monomindHookId(
        `sh -c 'p="$CLAUDE_PROJECT_DIR"; exec node "$p/.claude/helpers/hook-handler.cjs" route'`,
      ),
    ).toBe('hook-handler.cjs route');
    expect(
      monomindHookId(
        `node -e "var f=p.join(r,'.claude/helpers/auto-memory-hook.mjs');import(u.pathToFileURL(f).href)" sync`,
      ),
    ).toBe('auto-memory-hook.mjs sync');
    expect(
      monomindHookId(`sh -c 'exec node "$p/.claude/helpers/monolean-tracker.cjs"'`),
    ).toBe('monolean-tracker.cjs');
    expect(
      monomindHookId(
        'node "$(echo "$p")/.claude/helpers/handlers/capture-handler.cjs" subagent-start',
      ),
    ).toBe('handlers/capture-handler.cjs subagent-start');
  });

  it('does not claim user hooks, user files in .claude/helpers, $HOME helpers, or chained commands', () => {
    expect(monomindHookId('npx prettier --check .')).toBeUndefined();
    expect(monomindHookId('node "$HOME/.claude/helpers/my-notify.cjs"')).toBeUndefined();
    expect(monomindHookId('node .claude/helpers/my-notify.cjs')).toBeUndefined();
    expect(
      monomindHookId('node "$HOME/.claude/helpers/hook-handler.cjs" post-task'),
    ).toBeUndefined();
    expect(
      monomindHookId('echo a && node .claude/helpers/hook-handler.cjs post-task'),
    ).toBeUndefined();
    expect(
      monomindHookId('node .claude/helpers/hook-handler.cjs post-task && echo done'),
    ).toBeUndefined();
    expect(
      monomindHookId('node .claude/helpers/monograph-freshen.cjs --custom-flag'),
    ).toBeUndefined();
    expect(monomindHookId(undefined)).toBeUndefined();
  });
});

describe('mergeMonomindHooks on 2.16.2 settings', () => {
  it('the fixture really is the old shape', () => {
    const old = oldSettings();
    expect(missingMonomindHooks(old.hooks, reference())).toEqual([
      'PreToolUse: hook-handler.cjs pre-agent',
      'UserPromptSubmit: mesh-inbox.cjs',
      'SessionStart: mesh-title.cjs',
      'Stop: hook-handler.cjs kg-distill',
    ]);
    expect(msTimeoutHooks(old.hooks).length).toBeGreaterThan(20);
  });

  it('adds the pre-agent hook and converts ms timeouts to seconds', () => {
    const { hooks, added, timeoutsFixed } = mergeMonomindHooks(oldSettings().hooks, reference());
    expect(added).toEqual([
      'PreToolUse: hook-handler.cjs pre-agent',
      'UserPromptSubmit: mesh-inbox.cjs',
      'SessionStart: mesh-title.cjs',
      'Stop: hook-handler.cjs kg-distill',
    ]);
    const agentGroup = hooks.PreToolUse.find((g) => g.matcher === 'Task|Agent');
    expect(agentGroup?.hooks?.map((h) => monomindHookId(h.command))).toEqual([
      'hook-handler.cjs pre-agent',
    ]);
    expect(timeoutsFixed).toBeGreaterThan(20);
    expect(msTimeoutHooks(hooks)).toEqual([]);
    const route = hooks.UserPromptSubmit[0].hooks?.find(
      (h) => monomindHookId(h.command) === 'hook-handler.cjs route',
    );
    expect(route?.timeout).toBe(10); // 10000 ms → 10 s
    expect(missingMonomindHooks(hooks, reference())).toEqual([]);
  });

  it('leaves user hooks alone, timeouts included', () => {
    const { hooks } = mergeMonomindHooks(oldSettings().hooks, reference());
    expect(allEntries(hooks)).toContainEqual(USER_HOOK);
    expect(hooks.PostToolUse.find((g) => g.matcher === 'Read')?.hooks).toEqual([
      { type: 'command', command: 'echo read' },
    ]);
  });

  it('is idempotent', () => {
    const once = mergeMonomindHooks(oldSettings().hooks, reference());
    const twice = mergeMonomindHooks(once.hooks, reference());
    expect(twice.added).toEqual([]);
    expect(twice.timeoutsFixed).toBe(0);
    expect(twice.hooks).toEqual(once.hooks);
  });

  it('replaces both legacy Stop guards with the current opt-in guard (#903)', () => {
    const legacyForms = [
      `sh -c '[ "$MONOMIND_KG_NUDGE" = true ] || exit 0; p="$CLAUDE_PROJECT_DIR"; exec node "$p/.claude/helpers/hook-handler.cjs" kg-distill'`,
      `sh -c 'case "$MONOMIND_KG_NUDGE" in 0|false|off|no) exit 0;; esac; p="$CLAUDE_PROJECT_DIR"; exec node "$p/.claude/helpers/hook-handler.cjs" kg-distill'`,
    ];
    for (const legacy of legacyForms) {
      const old = oldSettings();
      old.hooks.Stop = [{ hooks: [{ type: 'command', command: legacy, timeout: 5 }] }];
      const once = mergeMonomindHooks(old.hooks, reference());
      expect(once.refreshed).toEqual(['Stop: hook-handler.cjs kg-distill']);
      const command = once.hooks.Stop[0].hooks?.[0].command ?? '';
      expect(command).not.toContain('= true');
      expect(command).not.toContain('0|false|off|no');
      expect(command).toContain('kg-distill');
      expect(once.hooks.Stop).toHaveLength(1);
      expect(mergeMonomindHooks(once.hooks, reference()).refreshed).toEqual([]);
    }
  });

  it('sets async: true on existing monomind side-effect hooks without touching sync or user hooks', () => {
    const old = oldSettings();
    const userSideEffectEventHook = { type: 'command', command: 'echo subagent-done', timeout: 5 };
    old.hooks.SubagentStop[0].hooks?.push({ ...userSideEffectEventHook });

    const { hooks, asyncUpdated } = mergeMonomindHooks(old.hooks, reference());

    const findEntry = (event: string, id: string, matcher?: string) =>
      hooks[event]
        ?.filter((g) => matcher === undefined || g.matcher === matcher)
        .flatMap((g) => g.hooks ?? [])
        .find((h) => monomindHookId(h.command) === id);

    // Existing monomind-owned side-effect hooks receive async: true
    expect(findEntry('PostToolUse', 'hook-handler.cjs post-graph-tool')?.async).toBe(true);
    expect(findEntry('UserPromptSubmit', 'monolean-tracker.cjs')?.async).toBe(true);
    expect(findEntry('SessionStart', 'control-start.cjs')?.async).toBe(true);
    expect(findEntry('PreCompact', 'hook-handler.cjs session-end', 'manual')?.async).toBe(true);
    expect(findEntry('PreCompact', 'hook-handler.cjs session-end', 'auto')?.async).toBe(true);
    expect(findEntry('SubagentStart', 'handlers/capture-handler.cjs subagent-start')?.async).toBe(
      true,
    );
    expect(findEntry('SubagentStop', 'hook-handler.cjs post-task')?.async).toBe(true);
    expect(findEntry('SubagentStop', 'handlers/capture-handler.cjs subagent-stop')?.async).toBe(
      true,
    );
    expect(asyncUpdated).toHaveLength(8);

    // Synchronous / gating hooks never get async: true
    expect(findEntry('PreToolUse', 'hook-handler.cjs pre-bash')?.async).toBeUndefined();
    expect(findEntry('PreToolUse', 'hook-handler.cjs pre-write')?.async).toBeUndefined();
    expect(findEntry('PreToolUse', 'hook-handler.cjs pre-agent')?.async).toBeUndefined();
    expect(findEntry('PreToolUse', 'hook-handler.cjs pre-search')?.async).toBeUndefined();
    expect(findEntry('PostToolUse', 'hook-handler.cjs post-edit')?.async).toBeUndefined();
    expect(findEntry('UserPromptSubmit', 'hook-handler.cjs route')?.async).toBeUndefined();
    expect(findEntry('UserPromptSubmit', 'mesh-inbox.cjs')?.async).toBeUndefined();
    expect(findEntry('SessionStart', 'hook-handler.cjs session-restore')?.async).toBeUndefined();
    expect(findEntry('SessionStart', 'mesh-title.cjs')?.async).toBeUndefined();
    expect(findEntry('SessionStart', 'monograph-freshen.cjs')?.async).toBeUndefined();
    expect(findEntry('SessionStart', 'monolean-activate.cjs')?.async).toBeUndefined();
    // SessionEnd session-end must remain synchronous even though PreCompact session-end is async
    expect(findEntry('SessionEnd', 'hook-handler.cjs session-end')?.async).toBeUndefined();
    expect(findEntry('PreCompact', 'hook-handler.cjs compact-manual')?.async).toBeUndefined();
    expect(findEntry('PreCompact', 'hook-handler.cjs compact-auto')?.async).toBeUndefined();
    expect(findEntry('SubagentStart', 'monolean-propagate.cjs')?.async).toBeUndefined();
    expect(findEntry('Stop', 'hook-handler.cjs kg-distill')?.async).toBeUndefined();

    // User-owned hooks (even inside events that have async monomind hooks) are never touched
    expect(allEntries(hooks)).toContainEqual(USER_HOOK);
    expect(allEntries(hooks)).toContainEqual(userSideEffectEventHook);

    // Second run is a no-op
    expect(mergeMonomindHooks(hooks, reference()).asyncUpdated).toEqual([]);
  });

  it('adds SubagentStart/SubagentStop capture hooks to installs that predate them', () => {
    const old = oldSettings();
    delete old.hooks.SubagentStart;
    delete old.hooks.SubagentStop;
    const { hooks, added } = mergeMonomindHooks(old.hooks, reference());
    expect(added).toContain('SubagentStart: handlers/capture-handler.cjs subagent-start');
    expect(added).toContain('SubagentStop: handlers/capture-handler.cjs subagent-stop');
    expect(hooks.SubagentStart).toHaveLength(1);
  });
});

describe('executeUpgrade(dir, true) merges hooks into settings.json', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'upgrade-settings-hooks-'));
    mkdirSync(join(dir, '.claude'), { recursive: true });
    writeFileSync(join(dir, '.claude', 'settings.json'), JSON.stringify(oldSettings(), null, 2));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('retires the Agent Teams flag an earlier init wrote, keeps a backup, and is idempotent (#655)', async () => {
    const settingsPath = join(dir, '.claude', 'settings.json');
    const result = await executeUpgrade(dir, true);
    const settings = JSON.parse(readFileSync(settingsPath, 'utf-8'));
    expect(settings.env).not.toHaveProperty('CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS');
    expect(settings.monomind).not.toHaveProperty('agentTeams');
    expect(result.settingsUpdated?.some((s) => s.includes('removed: an earlier init wrote it'))).toBe(true);
    const backup = JSON.parse(readFileSync(`${settingsPath}.bak-agent-teams`, 'utf-8'));
    expect(backup.env.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS).toBe('1');

    const again = await executeUpgrade(dir, true);
    expect(again.settingsUpdated?.some((s) => s.includes('AGENT_TEAMS'))).toBe(false);
  });

  it('writes the merged hooks and reports them', async () => {
    const result = await executeUpgrade(dir, true);
    expect(result.errors).toEqual([]);
    const settings = JSON.parse(readFileSync(join(dir, '.claude', 'settings.json'), 'utf-8'));
    expect(missingMonomindHooks(settings.hooks, reference())).toEqual([]);
    expect(msTimeoutHooks(settings.hooks)).toEqual([]);
    expect(allEntries(settings.hooks)).toContainEqual(USER_HOOK);
    expect(result.settingsUpdated).toContain('hooks.PreToolUse: hook-handler.cjs pre-agent');
    expect(result.settingsUpdated?.some((s) => /timeout\(s\) converted/.test(s))).toBe(true);
    expect(result.settingsUpdated?.some((s) => /marked async/.test(s))).toBe(true);

    const again = await executeUpgrade(dir, true);
    const settings2 = JSON.parse(readFileSync(join(dir, '.claude', 'settings.json'), 'utf-8'));
    expect(settings2.hooks).toEqual(settings.hooks);
    expect(again.settingsUpdated?.some((s) => s.startsWith('hooks.PreToolUse'))).toBe(false);
    expect(again.settingsUpdated?.some((s) => /marked async/.test(s))).toBe(false);
  });
});

describe('executeUpgrade(dir, true) creating a new settings.json (#665)', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'upgrade-new-settings-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('does not claim Agent Teams when the opt-in was not given', async () => {
    const result = await executeUpgrade(dir, true);
    const settings = JSON.parse(readFileSync(join(dir, '.claude', 'settings.json'), 'utf-8'));
    expect(settings.env ?? {}).not.toHaveProperty('CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS');
    expect(result.settingsUpdated).toEqual(['Created new settings.json']);
  });
});
