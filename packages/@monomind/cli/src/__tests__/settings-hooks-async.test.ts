import { describe, expect, it } from 'vitest';
import { generateSettings } from '../init/settings-generator.js';
import { DEFAULT_INIT_OPTIONS } from '../init/types.js';

type Hook = { command: string; async?: boolean };
type Hooks = Record<string, { matcher?: string; hooks: Hook[] }[]>;

const hooks = (generateSettings(DEFAULT_INIT_OPTIONS) as { hooks: Hooks }).hooks;

/** `Event:script subcommand` for every generated hook, split by `async`. */
function named(async: boolean): string[] {
  return Object.entries(hooks).flatMap(([event, groups]) =>
    groups
      .flatMap((g) => g.hooks)
      .filter((h) => (h.async === true) === async)
      .map((h) => {
        const m = h.command.match(/([\w-]+)\.cjs"'?\s*([\w-]*)/);
        return `${event}:${m?.[2] || m?.[1]}`;
      }),
  );
}

describe('generated hooks: async', () => {
  it('runs the pure side-effect hooks in the background', () => {
    expect(named(true).sort()).toEqual(
      [
        'PostToolUse:post-graph-tool',
        'UserPromptSubmit:monolean-tracker',
        'SessionStart:control-start',
        'PreCompact:session-end',
        'PreCompact:session-end',
        'SubagentStart:subagent-start',
        'SubagentStop:post-task',
        'SubagentStop:subagent-stop',
      ].sort(),
    );
  });

  // Gates and hooks whose output reaches the model must block. SessionEnd stays
  // synchronous too: Claude Code cancels async hooks still running at teardown.
  it('keeps gating, injecting and SessionEnd hooks synchronous', () => {
    expect(named(false)).toEqual(
      expect.arrayContaining([
        'PreToolUse:pre-bash',
        'PreToolUse:pre-write',
        'PreToolUse:pre-agent',
        'PreToolUse:pre-search',
        'PostToolUse:post-edit',
        'UserPromptSubmit:route',
        'UserPromptSubmit:mesh-inbox',
        'SessionStart:session-restore',
        'SessionStart:mesh-title',
        'SessionStart:monograph-freshen',
        'SessionStart:monolean-activate',
        'SubagentStart:monolean-propagate',
        'SessionEnd:session-end',
        'PreCompact:compact-manual',
        'PreCompact:compact-auto',
        'Stop:kg-distill',
      ]),
    );
  });
});
